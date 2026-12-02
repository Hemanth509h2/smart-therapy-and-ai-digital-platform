import { adminDb } from '@/lib/core/firebaseAdmin'
import { logError } from '@/lib/http/apiError'
import { clinicalRef, getClinicalData } from '@/lib/sessions/clinical'
import { openText } from '@/lib/sessions/transcript-store'

export interface ModuleEvent {
  module: string
  type: string
  detail: string
  timestamp: number
}

export interface SessionNote {
  content: string
  timestamp: string
}

export interface TranscriptLine {
  text: string
  speaker: string
  timestamp: number
  sessionMinute?: number
}

// The call plan the AI agent (ai/call_plan) made from the client's previous
// notes, with the therapist's ticks. Written by the AI Notes popup.
export interface CallPlan {
  focus?: string
  modules?: { id: string; name: string; reason?: string }[]
  tasks?: { id: string; text: string; done?: boolean }[]
}

export interface ReportInputs {
  transcript: TranscriptLine[]
  moduleEvents: ModuleEvent[]
  therapistNotes: SessionNote[]
  callPlan?: CallPlan | null
}

/**
 * Save the computed statistics next to the session they describe.
 *
 * Stored in Firestore rather than Postgres deliberately: the source data lives
 * here, the shape is evolving, and it needs no schema migration on a production
 * database. Written at report-generation time because the transcript these are
 * derived from is deleted after 24 hours.
 */
export async function saveReportStats(sessionId: string, stats: unknown): Promise<void> {
  try {
    // In the professional-only clinical doc: the client sees stats only through
    // GET /api/session-report, once the therapist has released the report.
    await clinicalRef(sessionId).set({ reportStats: stats }, { merge: true })
  } catch (e) {
    // A stats failure must never block the report itself.
    logError('report: failed to save session stats', e)
  }
}

export async function getReportStats(sessionId: string): Promise<unknown | null> {
  try {
    const priv = await clinicalRef(sessionId).get()
    const stats = priv.exists ? priv.data()?.reportStats : undefined
    if (stats !== undefined) return stats
    // Reports generated before the clinical doc existed kept stats on the parent.
    const snap = await adminDb().collection('sessions').doc(sessionId).get()
    return snap.exists ? (snap.data()?.reportStats ?? null) : null
  } catch (e) {
    logError('report: failed to read session stats', e)
    return null
  }
}

// What the report needs: the (English) transcript and the in-module activity
// timeline from the persistent `sessions/{id}` Firestore doc, and the
// therapist's in-call notes and the AI call plan from its professional-only
// `private/clinical` subdocument.
export async function getReportInputs(sessionId: string): Promise<ReportInputs> {
  const [snap, clinical] = await Promise.all([
    adminDb().collection('sessions').doc(sessionId).get(),
    getClinicalData(sessionId),
  ])
  const d = snap.exists ? snap.data() ?? {} : {}
  const plan = clinical.callPlan
  return {
    // Stored encrypted (lib/sessions/transcript-store.ts); decrypted here.
    transcript: Array.isArray(d.transcript)
      ? (d.transcript as TranscriptLine[]).map((l) => ({ ...l, text: openText(l?.text) })).filter((l) => l.text)
      : [],
    moduleEvents: Array.isArray(d.moduleEvents) ? (d.moduleEvents as ModuleEvent[]) : [],
    therapistNotes: clinical.therapistNotes as SessionNote[],
    callPlan: plan && typeof plan === 'object' ? (plan as CallPlan) : null,
  }
}
