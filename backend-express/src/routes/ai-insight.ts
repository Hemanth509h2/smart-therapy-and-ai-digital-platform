import { Router } from 'express';
import { prisma, appDb } from '@/lib/core/db';
import { requireActivePlan } from '@/lib/billing/subscriptions';
import { requireTherapist } from '@/lib/http/progressAuth';
import { alertAdmins, deliver } from '@/lib/email/notify';
import { safetyFlagAlert } from '@/lib/email/templates';
import { rejectIfLimited } from '@/lib/http/rateLimit';
import { optStr, strList } from '@/lib/http/validate';
import { callAIService } from '@/lib/ai-service';
import { appendCopilotEvent, getSessionActivity, hasAIConsent, readSessionDoc, transcriptFrom } from '@/lib/sessions/transcript-store';
import { getSetting } from '@/lib/core/settings';
import { errorResponse, logError, notYourProfile } from '@/lib/http/apiError';
import { clinicalRef } from '@/lib/sessions/clinical';
import { handle, send } from '@/lib/http/reply';

export const router = Router();

// "Asha K. Rao" -> "Asha". Everything after the first word is dropped before
// the name leaves for the third-party LLM.
function firstNameOnly(name: string | null | undefined): string {
  return (name ?? '').trim().split(/\s+/)[0] || 'Unknown'
}

// ---- /api/ai-insight -----------------------------------------------------------

router.post('/ai-insight', handle(async (req, res) => {
  try {
    // Authenticate before any consent/transcript/notes read, LLM call or write.
    const auth = await requireTherapist(req)
    if (!auth.ok) return send(res, auth.response)
    // Runs when the therapist presses Analyse; each call is an LLM request.
    if (await rejectIfLimited(res, { name: 'ai-insight', limit: 30, windowMs: 10 * 60 * 1000 }, auth.uid,
      'You have run AI analysis many times in the last few minutes. Wait a moment and try again.')) return

    if (!(await getSetting('features.aiInsights'))) {
      return res.status(503).json({ error: 'AI insights are turned off by an admin.' })
    }

    const body = req.body
    const { sessionId, therapistId: bodyTherapistId, clientProfile, transcriptWindowMinutes } = body

    if (!sessionId || typeof sessionId !== 'string') {
      return res.status(400).json({ error: "We couldn't tell which session this is for. Refresh the page and try again." })
    }

    if (!bodyTherapistId || typeof bodyTherapistId !== 'string') {
      return res.status(400).json({ error: "Your therapist profile hasn't loaded yet. Refresh the page and try again." })
    }
    if (!clientProfile || typeof clientProfile !== 'object') {
      return res.status(400).json({ error: "The client's details haven't loaded yet. Refresh the page and try again." })
    }

    // Kept as a required field for the existing req contract, but never
    // used: the client is taken from the verified session row below.
    if (!String(clientProfile.clientId ?? '')) {
      return res.status(400).json({ error: "The client's details haven't loaded yet. Refresh the page and try again." })
    }

    // The body's therapistId must be the caller's own uid; from here on only the
    // verified uid is used (study material, previous notes, usage logging).
    if (bodyTherapistId !== auth.uid) {
      return send(res, notYourProfile('this therapist profile'))
    }
    const therapistId = auth.uid
    const noPlan = await requireActivePlan({ therapistId: auth.therapist.id }, 'use AI insights')
    if (noPlan) return send(res, noPlan)

    // Ownership check before consent, transcript, notes, LLM calls or writes.
    // Non-owned and non-existent sessions get the same 404.
    const session = await prisma.session.findFirst({
      where: { id: sessionId, therapistId: auth.therapist.id },
      select: { id: true, clientId: true },
    })
    if (!session) {
      return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' })
    }

    // name/age/conditions are the owning therapist's descriptive input for the
    // prompt only — not identity. First name only: the model doesn't need the
    // client's full name (same as the session report).
    const age = Number(clientProfile.age ?? 0)
    const sessionNumber = Number(clientProfile.sessionNumber ?? 1)
    const client = {
      name: firstNameOnly(optStr(clientProfile.name, "The client's name", 120)),
      age: Number.isFinite(age) && age >= 0 && age <= 130 ? age : 0,
      conditions: Array.isArray(clientProfile.conditions)
        ? strList(clientProfile.conditions.map(String), "The client's conditions", 30, 100) ?? []
        : [],
      sessionNumber: Number.isFinite(sessionNumber) && sessionNumber >= 1 && sessionNumber <= 100_000 ? sessionNumber : 1,
    }

    // Dev test mode bypasses the both-consent gate so the copilot can be verified
    // solo (matches NEXT_PUBLIC_STT_TEST_MODE used for transcription).
    //
    // Hard-gated to non-production for the same reason as the transcription gate:
    // this path sends session audio transcripts to a third-party LLM, and must
    // not run on a real deployment without both parties having consented,
    // whatever the environment file happens to say.
    const sttTestMode =
      process.env.NEXT_PUBLIC_STT_TEST_MODE === 'true' &&
      process.env.NODE_ENV !== 'production'
    // One read of sessions/{id} serves consent, transcript and activity.
    const sessionDoc = await readSessionDoc(sessionId)
    const consent = hasAIConsent(sessionDoc)
    if (!consent && !sttTestMode) {
      return res.status(403).json({
          error: 'Both you and the client need to allow AI analysis before AI insights can run.',
          detail: 'Both therapist and client must consent to AI analysis',
        })
    }

    if (!Array.isArray(sessionDoc?.transcript) || sessionDoc!.transcript.length === 0) {
      return res.status(404).json({ error: 'There is no transcript for this session yet. AI insights appear once the conversation has been transcribed.' })
    }

    // Everything the AI service needs comes from here (it has no Firebase
    // access): this session's activity and notes, and this therapist's last
    // notes on this client, newest first.
    // The AI service only reads the last `windowMinutes` (by each line's
    // timestamp, ai/copilot/analysis.py), so only those lines are decrypted
    // and sent; a minute of slack covers clock differences.
    const windowMinutes = Number(transcriptWindowMinutes) || 5
    const existingTranscript = transcriptFrom(sessionDoc, Date.now() - (windowMinutes + 1) * 60_000)
    const [activity, previousNotes] = await Promise.all([
      getSessionActivity(sessionId, sessionDoc),
      prisma.therapistNote.findMany({
        where: { session: { therapistId: auth.therapist.id, clientId: session.clientId } },
        orderBy: { createdAt: 'desc' },
        take: 3,
        select: { content: true, createdAt: true },
      }),
    ])
    const { insight } = await callAIService('insight', sessionId, {
      // The study material (document_chunks) is keyed by the Firebase uid.
      therapistUid: therapistId,
      client,
      windowMinutes,
      transcript: existingTranscript,
      moduleEvents: activity.moduleEvents,
      inCallNotes: activity.inCallNotes,
      previousNotes: previousNotes.map((n, i) => ({
        content: n.content,
        createdAt: n.createdAt.toISOString(),
        sessionNumber: i + 1,
      })),
    })

    // Professional-only: the insight carries the risk level and detail, so it
    // goes in the clinical subdocument only the therapist may read, never on
    // the session doc the client can read.
    await clinicalRef(sessionId).set(
      {
        aiInsight: insight,
        aiInsightGeneratedAt: new Date().toISOString(),
      },
      { merge: true }
    )

    // Lightweight append-only audit trail of every copilot suggestion. Survives
    // alongside the transcript so the end-of-session report can reference it
    // (e.g. "copilot flagged a safeguarding concern mid-session"). Never blocks.
    await appendCopilotEvent(sessionId, {
      timestamp: Date.now(),
      summary: insight.summary,
      module: insight.module,
      riskFlag: insight.riskFlag,
      riskLevel: insight.riskLevel ?? 'none',
      riskDetail: insight.riskDetail ?? '',
    })

    // Log AI analysis as a usage event for the admin dashboard (therapistId here
    // is the Firebase uid; resolve to the therapist profile). Never block on this.
    let therapistProfileId: string | null = null
    try {
      const t = await appDb.profileTherapist.findUnique({ where: { userId: therapistId }, select: { id: true, trackUsage: true } })
      therapistProfileId = t?.id ?? null
      if (t?.trackUsage) {
        await appDb.usageEvent.create({ data: { therapistId: t.id, sessionId, type: 'AI_ANALYSIS' } })
      }
    } catch (e) {
      logError('ai-insight usage event', e)
    }

    // Persist risk flags for the admin Sessions monitor. The copilot re-runs
    // every few minutes, so skip a flag already raised (and not yet
    // acknowledged) for this session at this level in the last 30 minutes.
    const level = insight.riskLevel
    if (insight.riskFlag && (level === 'watch' || level === 'urgent')) {
      try {
        const recent = await prisma.riskFlag.findFirst({
          where: { sessionId, level, acknowledgedAt: null, raisedAt: { gte: new Date(Date.now() - 30 * 60_000) } },
          select: { id: true },
        })
        if (!recent) {
          await prisma.riskFlag.create({
            data: { sessionId, therapistId: therapistProfileId, level, detail: insight.riskDetail || null },
          })
          // Therapist name and severity only: the flag's detail, the
          // transcript and the client stay in the admin console.
          const therapistName = `${auth.therapist.firstName ?? ''} ${auth.therapist.lastName ?? ''}`.trim() || 'a therapist'
          await deliver(alertAdmins('safety', safetyFlagAlert({ therapistName, severity: level, at: new Date() })))
        }
      } catch (e) {
        logError('Failed to record risk flag', e)
      }
    }

    return res.json({ insight })
  } catch (error: any) {
    return send(res, errorResponse(error, 'ai-insight'))
  }
}));
