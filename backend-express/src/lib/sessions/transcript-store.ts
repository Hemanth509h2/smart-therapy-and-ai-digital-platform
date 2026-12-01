import { FieldValue } from 'firebase-admin/firestore'
import { logError } from '@/lib/http/apiError'
import { adminDb } from '@/lib/core/firebaseAdmin'
import { clinicalRef, getClinicalData } from '@/lib/sessions/clinical'

// Session data on the persistent `sessions/{id}` Firestore doc that the AI
// features read (the AI work itself runs in the Python AI service, see
// lib/ai-service.ts): the live transcript, consent, module activity and in-call
// notes, plus the copilot's audit trail. The notes and the audit trail are
// professional-only and live in `sessions/{id}/private/clinical` (clinical.ts).

// One transcript line, as written by the therapist's browser
// (frontend/src/hooks/useSessionTranscription.ts).
export interface TranscriptChunk {
  text: string
  speaker: 'therapist' | 'client' | 'unknown'
  timestamp: number
  sessionMinute: number
}

export async function getSessionTranscript(
  sessionId: string
): Promise<TranscriptChunk[]> {
  const ref = adminDb().collection('sessions').doc(sessionId)
  const doc = await ref.get()
  if (!doc.exists) return []
  return (doc.data()?.transcript ?? []) as TranscriptChunk[]
}

export async function checkAIConsent(
  sessionId: string
): Promise<boolean> {
  const ref = adminDb().collection('sessions').doc(sessionId)
  const doc = await ref.get()
  if (!doc.exists) return false
  const consent = doc.data()?.aiConsent
  return consent?.therapist === true && consent?.client === true
}

export interface SessionActivity {
  // Human-readable summaries of what happened inside therapy modules this session.
  moduleEvents: string[]
  // The therapist's in-call typed notes (optional — often empty).
  inCallNotes: string[]
}

// Pull the in-session activity timeline (`sessions/{id}`) and the in-call notes
// (`sessions/{id}/private/clinical`). Feeds the copilot so suggestions account
// for what was actually DONE, not just what was said.
export async function getSessionActivity(
  sessionId: string
): Promise<SessionActivity> {
  const [doc, clinical] = await Promise.all([
    adminDb().collection('sessions').doc(sessionId).get(),
    getClinicalData(sessionId),
  ])
  const d = doc.exists ? doc.data() ?? {} : {}
  const moduleEvents = Array.isArray(d.moduleEvents)
    ? (d.moduleEvents as Array<{ detail?: unknown }>)
        .map(e => (typeof e?.detail === 'string' ? e.detail : ''))
        .filter(Boolean)
    : []
  const inCallNotes = (clinical.therapistNotes as Array<{ content?: unknown }>)
    .map(n => (typeof n?.content === 'string' ? n.content : ''))
    .filter(Boolean)
  return { moduleEvents, inCallNotes }
}

export interface CopilotEventLog {
  timestamp: number
  summary: string
  module: string
  riskFlag: boolean
  riskLevel: string
  riskDetail: string
}

// Lightweight audit trail of every copilot suggestion the therapist requested.
// Append-only on the professional-only clinical doc (it carries risk levels and
// details, which the client must never be able to read), so it can later feed
// the end-of-session report ("copilot flagged a concern at 14:32").
// Fire-and-forget: a logging failure must never break the live copilot.
export async function appendCopilotEvent(
  sessionId: string,
  event: CopilotEventLog
): Promise<void> {
  try {
    await clinicalRef(sessionId).set(
      {
        copilotEvents: FieldValue.arrayUnion(event),
        copilotEventsLastUpdated: FieldValue.serverTimestamp(),
      },
      { merge: true }
    )
  } catch (e) {
    logError('transcript-store: failed to log copilot event', e)
  }
}
