import { adminDb } from '@/lib/core/firebaseAdmin'

// Professional-only session data: `sessions/{id}/private/clinical`.
//
// The parent `sessions/{id}` doc is readable by every session member, including
// the client and admitted guests, so it must never hold the therapist's notes,
// the copilot's insight or its risk assessments. Those live in this subdocument,
// which firestore.rules let only the session's own therapist read (and write the
// notes/call plan); everything else here is written by the server (Admin SDK).
//
//   therapistNotes[], therapistNotesLastUpdated, callPlan   therapist's browser
//   aiInsight, aiInsightGeneratedAt                          /api/ai-insight
//   copilotEvents[], copilotEventsLastUpdated                /api/ai-insight
//   recommendations/{recordId}                               /api/ai-insight, append-only traces
//   reportStats, reportJob                                   /api/session-report
//
// Sessions created before the move may still carry these fields on the parent
// doc until scripts/maintenance/move-clinical-fields.mjs has run; the readers
// below fall back to them so reports keep working in between.

export const CLINICAL_FIELDS = [
  'therapistNotes',
  'therapistNotesLastUpdated',
  'callPlan',
  'aiInsight',
  'aiInsightGeneratedAt',
  'copilotEvents',
  'copilotEventsLastUpdated',
  'reportStats',
] as const

export function clinicalRef(sessionId: string) {
  return adminDb().collection('sessions').doc(sessionId).collection('private').doc('clinical')
}

export interface ClinicalData {
  therapistNotes: unknown[]
  callPlan: unknown
  copilotEvents: unknown[]
}

/** The clinical fields, from the private doc plus any legacy copy on the
 *  parent. Pass the parent `sessions/{id}` data when the caller has already
 *  read it, so it isn't fetched twice. */
export async function getClinicalData(sessionId: string, parentData?: Record<string, any> | null): Promise<ClinicalData> {
  const [priv, legacy] = await Promise.all([
    clinicalRef(sessionId).get(),
    parentData !== undefined
      ? Promise.resolve(parentData ?? {})
      : adminDb().collection('sessions').doc(sessionId).get().then((d) => (d.exists ? d.data() ?? {} : {})),
  ])
  const p = priv.exists ? priv.data() ?? {} : {}
  const list = (v: unknown) => (Array.isArray(v) ? v : [])
  return {
    therapistNotes: [...list(legacy.therapistNotes), ...list(p.therapistNotes)],
    callPlan: p.callPlan ?? legacy.callPlan ?? null,
    copilotEvents: [...list(legacy.copilotEvents), ...list(p.copilotEvents)],
  }
}
