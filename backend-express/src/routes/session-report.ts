import { Router } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/core/db';
import { therapistIdForUser } from '@/lib/core/links';
import { requireActivePlan } from '@/lib/billing/subscriptions';
import { requireAiReportQuota } from '@/lib/billing/planLimits';
import { requireAuth } from '@/lib/http/apiAuth';
import { requireTherapist } from '@/lib/http/progressAuth';
import { checkAIConsent } from '@/lib/sessions/transcript-store';
import { deliver, notify } from '@/lib/email/notify';
import { reportReadyEmail } from '@/lib/email/templates';
import { emailForUser } from '@/lib/email/recipients';
import { generateSessionReport, type ReportClient } from '@/lib/reports/generate';
import { getReportStats } from '@/lib/reports/session-data';
import { claimReportJob, finishReportJob, getReportJob, runInBackground } from '@/lib/reports/job';
import { BACKGROUND_TIMEOUT_MS } from '@/lib/ai-service';
import { PublicError, errorResponse, logError } from '@/lib/http/apiError';
import { handle, queryParams, send } from '@/lib/http/reply';
import { rejectIfLimited } from '@/lib/http/rateLimit';

export const router = Router();

// ---- /api/session-report -------------------------------------------------------

function ageFrom(dob: Date | null | undefined): number | undefined {
  if (!dob) return undefined
  const diff = Date.now() - new Date(dob).getTime()
  return Math.max(0, Math.floor(diff / (365.25 * 24 * 3600 * 1000)))
}


// Fetch the stored report for a session. Readable by the therapist who owns the
// session, or by the session's own client once the therapist has released it
// (visibleToClient). A missing report and one the caller may not see both
// return { report: null, stats: null }, so session IDs cannot be probed.
router.get('/session-report', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req)
    if (!auth.ok) return send(res, auth.response)

    const sessionId = queryParams(req).get('sessionId')
    if (!sessionId) {
      return res.status(400).json({ error: "We couldn't tell which session this is for. Refresh the page and try again." })
    }

    const [user, therapistId] = await Promise.all([
      prisma.user.findUnique({
        where: { id: auth.uid },
        select: { role: true, client: { select: { id: true } } },
      }),
      therapistIdForUser(auth.uid),
    ])

    let where: Prisma.SessionReportWhereInput
    if (user?.role === 'THERAPIST' && therapistId) {
      where = { sessionId, session: { therapistId } }
    } else if (user?.role === 'CLIENT' && user.client) {
      where = { sessionId, visibleToClient: true, session: { clientId: user.client.id } }
    } else {
      return res.status(403).json({ error: "Only the session's therapist or client can view this report." })
    }

    const isTherapist = user.role === 'THERAPIST' && !!therapistId
    const [report, ownsSession] = await Promise.all([
      prisma.sessionReport.findFirst({ where }),
      // The job state is only for the session's own therapist (another
      // therapist must not learn it exists, its timing or its error).
      isTherapist
        ? prisma.session.count({ where: { id: sessionId, therapistId: therapistId! } }).then((n) => n > 0)
        : false,
    ])
    // Stats live in Firestore, saved when the report was generated; the job
    // state (see POST) is for the therapist's browser to poll.
    const [stats, job] = await Promise.all([
      report ? getReportStats(sessionId) : null,
      ownsSession ? getReportJob(sessionId).catch(() => null) : null,
    ])
    return res.json({ report, stats, job })
  } catch (e: any) {
    return send(res, errorResponse(e, 'session-report get'))
  }
}));

// Start generating (or regenerating) the report for a session. Only the
// therapist who owns the session may do this.
//
// Answers 202 { job } at once and generates in the background: a report can
// take longer than a request may stay open (Vercel maxDuration 60s). The
// browser polls GET /api/session-report until `job.status` is 'done' (the
// report is then in `report`) or 'failed' (`job.error` says why). A second
// POST while a job is running joins that job instead of starting another.
router.post('/session-report', handle(async (req, res) => {
  try {
    const auth = await requireTherapist(req)
    if (!auth.ok) return send(res, auth.response)
    // Each generation is a long LLM request.
    if (await rejectIfLimited(res, { name: 'session-report', limit: 20, windowMs: 60 * 60 * 1000 }, auth.uid,
      'You have generated many reports in the last hour. Wait a little and try again.')) return

    const { sessionId } = req.body
    if (!sessionId || typeof sessionId !== 'string') {
      return res.status(400).json({ error: "We couldn't tell which session this is for. Refresh the page and try again." })
    }

    // Not-owned and non-existent sessions are indistinguishable (both 404).
    const session = await prisma.session.findFirst({
      where: { id: sessionId, therapistId: auth.therapist.id },
      include: { client: true },
    })
    if (!session) {
      return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' })
    }
    const noPlan = await requireActivePlan({ therapistId: session.therapistId }, 'generate a session report')
    if (noPlan) return send(res, noPlan)
    // Hard limit: AI session reports per month on the therapist's plan.
    const overQuota = await requireAiReportQuota(session.therapistId, sessionId)
    if (overQuota) return send(res, overQuota)

    // The report sends the session's notes, activity and transcript to a
    // third-party LLM, so it needs the same consent as the in-call AI features:
    // both the therapist and the client agreed at the start of the session.
    // Same dev-only bypass as /api/ai-insight, never in production.
    const sttTestMode =
      process.env.NEXT_PUBLIC_STT_TEST_MODE === 'true' &&
      process.env.NODE_ENV !== 'production'
    if (!sttTestMode && !(await checkAIConsent(sessionId))) {
      return res.status(403).json({
        error: "An AI report needs both you and the client to have allowed AI features for this session. You can still write your own notes.",
      })
    }

    const priorCount = await prisma.session.count({
      where: {
        therapistId: session.therapistId,
        clientId: session.clientId,
        createdAt: { lte: session.createdAt },
      },
    })

    const { job, started } = await claimReportJob(sessionId)
    if (!started) return res.status(202).json({ job })

    runInBackground(runReportJob({
      sessionId,
      therapistId: session.therapistId,
      clientId: session.clientId,
      // First name only: the model doesn't need the client's full name.
      client: {
        name: session.client.firstName.trim(),
        age: ageFrom(session.client.dateOfBirth),
        conditions: session.client.diagnosis,
        sessionNumber: priorCount,
      },
      therapistUid: auth.uid,
      therapistFirstName: auth.therapist.firstName,
      sessionDate: session.startedAt ?? session.scheduledAt,
    }))

    return res.status(202).json({ job })
  } catch (e: any) {
    return send(res, errorResponse(e, 'session-report generate', "We couldn't generate the report. Please try again."))
  }
}));

// The background half of POST: generate, save, e-mail, and record the outcome
// on the job. Never throws.
async function runReportJob(p: {
  sessionId: string
  therapistId: string
  clientId: string
  client: ReportClient
  therapistUid: string
  therapistFirstName: string | null
  sessionDate: Date
}): Promise<void> {
  try {
    const { content, model } = await generateSessionReport(p.sessionId, p.client, { timeoutMs: BACKGROUND_TIMEOUT_MS })

    await prisma.sessionReport.upsert({
      where: { sessionId: p.sessionId },
      create: {
        sessionId: p.sessionId,
        therapistId: p.therapistId,
        clientId: p.clientId,
        content,
        model,
      },
      update: {
        content,
        model,
        aiGenerated: true,
        editedByTherapist: false,
        editedAt: null,
        generatedAt: new Date(),
      },
    })
    await finishReportJob(p.sessionId, {})

    // Usually requested as the call ends, so the therapist may have left the
    // page: tell them the draft is waiting.
    await deliver(notify('sessions', await emailForUser(p.therapistUid), reportReadyEmail({
      firstName: p.therapistFirstName,
      sessionDate: p.sessionDate,
    })))
  } catch (e) {
    logError('session-report job', e)
    const error = e instanceof PublicError ? e.message : "We couldn't generate the report. Please try again."
    await finishReportJob(p.sessionId, { error }).catch((err) => logError('session-report job state', err))
  }
}

// Save the therapist's edits to the report body. Only the therapist who owns
// the session may do this.
router.patch('/session-report', handle(async (req, res) => {
  try {
    const auth = await requireTherapist(req)
    if (!auth.ok) return send(res, auth.response)

    const { sessionId, content } = req.body
    if (!sessionId || typeof content !== 'string') {
      return res.status(400).json({ error: "The report can't be empty. Add some text and save again." })
    }
    if (content.length > 100_000) {
      return res.status(400).json({ error: 'The report is too long (at most 100,000 characters).' })
    }
    const noPlan = await requireActivePlan({ therapistId: auth.therapist.id }, 'edit session reports')
    if (noPlan) return send(res, noPlan)
    // Ownership is part of the update's filter, so a report on another
    // therapist's session can never be written. A missing or non-owned report
    // fails with P2025, which errorResponse maps to the same 404.
    const report = await prisma.sessionReport.update({
      where: { sessionId, session: { therapistId: auth.therapist.id } },
      data: { content, editedByTherapist: true, editedAt: new Date() },
    })
    return res.json({ report })
  } catch (e: any) {
    return send(res, errorResponse(e, 'session-report save', "We couldn't save the report. Please try again."))
  }
}));
