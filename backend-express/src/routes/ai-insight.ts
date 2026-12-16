import { Router } from 'express';
import { prisma, appDb } from '@/lib/core/db';
import { requireActivePlan } from '@/lib/billing/subscriptions';
import { requireTherapist } from '@/lib/http/progressAuth';
import { alertAdmins, deliver } from '@/lib/email/notify';
import { safetyFlagAlert } from '@/lib/email/templates';
import { rejectIfLimited } from '@/lib/http/rateLimit';
import { callAIService } from '@/lib/ai-service';
import { appendCopilotEvent, appendRecommendationRecord, getSessionActivity, hasAIConsent, readSessionDoc, transcriptFrom } from '@/lib/sessions/transcript-store';
import { getSetting } from '@/lib/core/settings';
import { errorResponse, logError, notYourProfile } from '@/lib/http/apiError';
import { clinicalRef } from '@/lib/sessions/clinical';
import { handle, send } from '@/lib/http/reply';
import { ALL_MODULE_IDS, MODULE_CATEGORIES } from '@/lib/modules/modules';
import { sanitizeAttention } from '@/lib/sessions/attention';

export const router = Router();

// Read one server-created recommendation trace for the session's therapist.
router.get('/sessions/:sessionId/recommendation-traces/:recordId', handle(async (req, res) => {
  try {
    const auth = await requireTherapist(req)
    if (!auth.ok) return send(res, auth.response)
    const session = await prisma.session.findFirst({
      where: { id: req.params.sessionId, therapistId: auth.therapist.id },
      select: { id: true },
    })
    if (!session) return res.status(404).json({ error: 'This recommendation trace is unavailable.' })
    const record = await clinicalRef(session.id).collection('recommendations').doc(req.params.recordId).get()
    if (!record.exists) return res.status(404).json({ error: 'This recommendation trace is unavailable.' })
    return res.json({ record: record.data() })
  } catch (error: any) {
    return send(res, errorResponse(error, 'recommendation trace GET'))
  }
}))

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
    const { sessionId, therapistId: bodyTherapistId, transcriptWindowMinutes } = body

    if (!sessionId || typeof sessionId !== 'string') {
      return res.status(400).json({ error: "We couldn't tell which session this is for. Refresh the page and try again." })
    }

    if (!bodyTherapistId || typeof bodyTherapistId !== 'string') {
      return res.status(400).json({ error: "Your therapist profile hasn't loaded yet. Refresh the page and try again." })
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
      include: { client: { select: { firstName: true, dateOfBirth: true, diagnosis: true } } },
    })
    if (!session) {
      return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' })
    }

    // Identity and clinical context come from the owned session's database
    // relation. Do not fabricate values when a legacy profile lacks DOB.
    const dob = session.client.dateOfBirth
    const today = new Date()
    let age: number | undefined
    if (dob && dob.getTime() <= today.getTime()) {
      age = today.getUTCFullYear() - dob.getUTCFullYear()
      if (today.getUTCMonth() < dob.getUTCMonth() ||
          (today.getUTCMonth() === dob.getUTCMonth() && today.getUTCDate() < dob.getUTCDate())) age--
      if (age < 0 || age > 130) age = undefined
    }
    const orderedSessions = await prisma.session.findMany({
      where: { therapistId: auth.therapist.id, clientId: session.clientId, status: { not: 'CANCELLED' } },
      orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    })
    const sessionPosition = orderedSessions.findIndex((item) => item.id === session.id)
    const client = {
      name: firstNameOnly(session.client.firstName),
      ...(age !== undefined ? { age } : {}),
      conditions: Array.isArray(session.client.diagnosis) ? session.client.diagnosis : [],
      ...(sessionPosition >= 0 ? { sessionNumber: sessionPosition + 1 } : {}),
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
    // Camera-derived numbers from the therapist's browser (useAttentionScoring),
    // which only runs with both consents, checked above for this request too.
    const attention = sanitizeAttention(body.attention, windowMinutes)
    const existingTranscript = transcriptFrom(sessionDoc, Date.now() - (windowMinutes + 1) * 60_000)
    const [activity, previousNotes] = await Promise.all([
      getSessionActivity(sessionId, sessionDoc),
      prisma.therapistNote.findMany({
        where: {
          isPrivate: false,
          session: { therapistId: auth.therapist.id, clientId: session.clientId, id: { not: sessionId } },
        },
        orderBy: { createdAt: 'desc' },
        take: 3,
        select: { id: true, sessionId: true, content: true, createdAt: true },
      }),
    ])
    const moduleOverrides = await appDb.moduleSetting.findMany({
      where: { enabled: false },
      select: { moduleId: true },
    })
    const disabledModules = new Set(moduleOverrides.map((row) => row.moduleId))
    const availableModules = ALL_MODULE_IDS.filter((id) =>
      (auth.therapist.allModulesAllowed || auth.therapist.moduleAccess.includes(id)) && !disabledModules.has(id)
    )
    const moduleCatalogue = Object.fromEntries(MODULE_CATEGORIES.flatMap((category) =>
      category.modules.filter((module) => availableModules.includes(module.id)).map((module) => [module.id, {
        name: module.name, category: category.name, desc: module.desc,
      }])
    ))
    const { insight } = await callAIService('insight', sessionId, {
      // The study material (document_chunks) is keyed by the Firebase uid.
      therapistUid: therapistId,
      therapistProfileId: auth.therapist.id,
      clientId: session.clientId,
      client,
      availableModules,
      moduleCatalogue,
      windowMinutes,
      transcript: existingTranscript,
      attention,
      moduleEvents: activity.moduleEvents,
      inCallNotes: activity.inCallNotes,
      previousNotes: previousNotes.map((n) => {
        const sessionNumber = orderedSessions.findIndex((item) => item.id === n.sessionId) + 1
        return {
          id: n.id,
          sessionId: n.sessionId,
          content: n.content,
          createdAt: n.createdAt.toISOString(),
          ...(sessionNumber > 0 ? { sessionNumber } : {}),
        }
      }),
    })
    // Fail closed if the model or a stale AI service returns anything outside
    // the therapist's current access, canonical catalogue, or enabled modules.
    if (!availableModules.includes(insight.module)) insight.module = ''
    if (!['available', 'empty', 'unavailable', 'partial'].includes(insight.historyStatus ?? '')) {
      insight.historyStatus = 'unavailable'
      insight.historyReason = 'status_missing'
    }
    if (insight.historyStatus === 'unavailable' || insight.historyStatus === 'partial') {
      const status = insight.historyStatus
      const knownReasons = new Set(['not_configured', 'session_scope_unavailable', 'session_scope_mismatch', 'retrieval_error', 'status_missing'])
      const reason = typeof insight.historyReason === 'string' && knownReasons.has(insight.historyReason)
        ? insight.historyReason : 'unspecified'
      logError(`ai-insight: historical retrieval ${status}; reason=${reason}`, new Error('historical retrieval incomplete'))
      insight.historyUsed = status === 'partial'
    } else {
      insight.historyUsed = insight.historyStatus === 'available'
    }

    const generatedAt = Number.isFinite(insight.generatedAt) ? insight.generatedAt : Date.now()
    const transcriptObservations = existingTranscript
      .filter((line) => line.speaker === 'client' && typeof line.text === 'string')
      .slice(-8)
      .map((line) => ({ timestamp: line.timestamp, speaker: 'client', excerpt: line.text.slice(0, 240) }))
    const clinicalEvidenceReferences = insight.module && Array.isArray(insight.moduleEvidence)
      ? insight.moduleEvidence.filter((evidence) => evidence.moduleId === insight.module).map((evidence) => ({
          source: 'module_report_chunks', moduleId: evidence.moduleId,
          moduleName: evidence.moduleName, section: evidence.section, score: evidence.score,
        }))
      : []
    const recommendationRecordId = await appendRecommendationRecord(sessionId, {
      sessionId,
      clientId: session.clientId,
      therapistProfileId: auth.therapist.id,
      timestamp: new Date(generatedAt).toISOString(),
      transcriptWindowMinutes: windowMinutes,
      transcriptObservations,
      historicalObservations: previousNotes.map((note) => {
        const sessionNumber = orderedSessions.findIndex((item) => item.id === note.sessionId) + 1
        return {
          noteId: note.id,
          sessionId: note.sessionId,
          ...(sessionNumber > 0 ? { sessionNumber } : {}),
          recordedAt: note.createdAt.toISOString(),
          excerpt: note.content.slice(0, 240),
        }
      }),
      historyStatus: insight.historyStatus ?? 'unavailable',
      historyReason: insight.historyReason ?? null,
      historyReferences: Array.isArray(insight.historyReferences) ? insight.historyReferences.slice(0, 30) : [],
      clinicalEvidenceReferences,
      attentionObservations: attention,
      riskAssessment: insight.riskAssessment ?? {
        level: insight.riskLevel ?? 'none', cue: '', detail: insight.riskDetail ?? '',
      },
      recommendedModuleId: insight.module || null,
      explanation: insight.recommendationExplanation || insight.summary || '',
      model: insight.model || 'unknown',
      pipelineVersion: insight.pipelineVersion || 'unknown',
    })
    insight.recommendationRecordId = recommendationRecordId

    // Professional-only: the insight carries the risk level and detail, so it
    // goes in the clinical subdocument only the therapist may read, never on
    // the session doc the client can read.
    await clinicalRef(sessionId).set(
      {
        aiInsight: insight,
        aiInsightGeneratedAt: new Date(generatedAt).toISOString(),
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
