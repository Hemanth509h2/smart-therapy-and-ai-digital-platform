import { FieldValue } from '@/lib/core/firestore'
import { logError } from '@/lib/http/apiError'
import { adminDb } from '@/lib/core/firebaseAdmin'
import { clinicalRef, getClinicalData } from '@/lib/sessions/clinical'
import { decryptText, encryptText, isTranscriptEncryptionEnabled } from '@/lib/sessions/transcript-crypto'
import type { AttentionIndicators } from '@/lib/sessions/attention'

// Session data on the persistent `sessions/{id}` Firestore doc that the AI
// features read (the AI work itself runs in the Python AI service, see
// lib/ai-service.ts): the live transcript, consent, module activity and in-call
// notes, plus the copilot's audit trail. The notes and the audit trail are
// professional-only and live in `sessions/{id}/private/clinical` (clinical.ts).

// One transcript line. The therapist's browser sends it to
// POST /api/sessions/:id/logs (routes/session-logs.ts), which stores it here.
export interface TranscriptChunk {
  text: string
  speaker: 'therapist' | 'client' | 'unknown'
  timestamp: number
  sessionMinute: number
}

// One finished caption (frontend/src/lib/captionLog.ts). `original` is the
// source-language text when `text` is a translation, else ''.
export interface StoredCaption {
  id: string
  speaker: string
  text: string
  original: string
  at: number
}

// ---- Encryption at rest -----------------------------------------------------
// The spoken words in `transcript[]` and `captions[]` are stored encrypted
// (AES-256-GCM, lib/sessions/transcript-crypto.ts) when
// TRANSCRIPT_ENCRYPTION_ENABLED=true. Only the server holds the key, so the
// browser never writes these arrays itself (firestore.rules) and reads them
// back decrypted through GET /api/sessions/:id/logs.

/** The stored form of spoken text. Throws TranscriptCryptoError when
 *  encryption is on but the key is missing or invalid: never falls back to
 *  storing plain text. */
export function sealText(plain: string): string {
  return isTranscriptEncryptionEnabled() ? encryptText(plain) : plain
}

let warnedUnreadable = false
/** Readable text: decrypts 'v1:' values and passes older plain text through.
 *  A value that can't be decrypted (key changed or data damaged) reads as ''. */
export function openText(stored: unknown): string {
  if (typeof stored !== 'string') return ''
  try {
    return decryptText(stored)
  } catch (e) {
    if (!warnedUnreadable) {
      warnedUnreadable = true
      logError('transcript-store: a stored transcript line could not be decrypted (was TRANSCRIPT_ENCRYPTION_KEY changed?)', e)
    }
    return ''
  }
}

function openTranscript(raw: unknown): TranscriptChunk[] {
  if (!Array.isArray(raw)) return []
  return (raw as Array<Record<string, unknown>>)
    .map((l) => ({ ...(l as unknown as TranscriptChunk), text: openText(l?.text) }))
    .filter((l) => l.text)
    .filter(firstOfEach((l) => `${l.timestamp}|${l.speaker}|${l.text}`))
}

// Encrypted entries never compare equal, so arrayUnion no longer drops a line
// the browser sent twice (a retry after a lost response). Drop repeats here.
function firstOfEach<T>(key: (x: T) => string): (x: T) => boolean {
  const seen = new Set<string>()
  return (x) => {
    const k = key(x)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  }
}

function openCaptions(raw: unknown): StoredCaption[] {
  if (!Array.isArray(raw)) return []
  return (raw as Array<Record<string, unknown>>)
    .map((c) => ({ ...(c as unknown as StoredCaption), text: openText(c?.text), original: openText(c?.original) }))
    .filter((c) => c.text)
    .filter(firstOfEach((c) => String(c.id)))
}

/** The `sessions/{id}` document's data, or null when it doesn't exist. Read
 *  it once and pass it to the *From helpers below instead of re-reading. */
export async function readSessionDoc(sessionId: string): Promise<Record<string, any> | null> {
  const doc = await adminDb().collection('sessions').doc(sessionId).get()
  return doc.exists ? doc.data() ?? {} : null
}

/** Both the therapist and the client allowed AI features for the session. */
export function hasAIConsent(data: Record<string, any> | null): boolean {
  const consent = data?.aiConsent
  return consent?.therapist === true && consent?.client === true
}

/** The decrypted transcript. With `sinceMs`, only lines whose (plain)
 *  timestamp is at or after it are decrypted and returned. */
export function transcriptFrom(data: Record<string, any> | null, sinceMs?: number): TranscriptChunk[] {
  const raw: unknown[] = Array.isArray(data?.transcript) ? data!.transcript : []
  if (sinceMs === undefined) return openTranscript(raw)
  return openTranscript(raw.filter((l) => Number((l as { timestamp?: unknown })?.timestamp) >= sinceMs))
}

export async function getSessionTranscript(
  sessionId: string
): Promise<TranscriptChunk[]> {
  return transcriptFrom(await readSessionDoc(sessionId))
}

/** Both logs, decrypted, for the session's therapist. `from` skips entries
 *  the caller already has (the arrays only grow), and `totals` gives each
 *  array's stored length to pass back as the next `from`. A total smaller than
 *  the caller's offset means the logs were cleared: start again from 0. */
export async function readSessionLogs(
  sessionId: string,
  from: { transcript?: number; captions?: number } = {}
): Promise<{
  transcript: TranscriptChunk[]
  captions: StoredCaption[]
  totals: { transcript: number; captions: number }
}> {
  const doc = await adminDb().collection('sessions').doc(sessionId).get()
  const d = doc.exists ? doc.data() ?? {} : {}
  const rawT: unknown[] = Array.isArray(d.transcript) ? d.transcript : []
  const rawC: unknown[] = Array.isArray(d.captions) ? d.captions : []
  return {
    transcript: openTranscript(rawT.slice(from.transcript ?? 0)),
    captions: openCaptions(rawC.slice(from.captions ?? 0)),
    totals: { transcript: rawT.length, captions: rawC.length },
  }
}

/** Append transcript lines and captions, encrypting the spoken text first.
 *  Bumps transcriptLastUpdated so the retention job clears them. Throws if the
 *  session doc doesn't exist yet (Firestore NOT_FOUND) or encryption fails. */
export async function appendSessionLogs(
  sessionId: string,
  lines: TranscriptChunk[],
  captions: StoredCaption[]
): Promise<void> {
  if (!lines.length && !captions.length) return
  const update: Record<string, unknown> = { transcriptLastUpdated: FieldValue.serverTimestamp() }
  if (lines.length) {
    update.transcript = FieldValue.arrayUnion(...lines.map((l) => ({ ...l, text: sealText(l.text) })))
  }
  if (captions.length) {
    update.captions = FieldValue.arrayUnion(
      ...captions.map((c) => ({ ...c, text: sealText(c.text), original: c.original ? sealText(c.original) : '' }))
    )
  }
  await adminDb().collection('sessions').doc(sessionId).update(update)
}

export async function checkAIConsent(
  sessionId: string
): Promise<boolean> {
  return hasAIConsent(await readSessionDoc(sessionId))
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
  sessionId: string,
  sessionData?: Record<string, any> | null
): Promise<SessionActivity> {
  const d = sessionData !== undefined ? sessionData ?? {} : (await readSessionDoc(sessionId)) ?? {}
  const clinical = await getClinicalData(sessionId, d)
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

export interface RecommendationTraceRecord {
  sessionId: string
  clientId: string
  therapistProfileId: string
  timestamp: string
  transcriptWindowMinutes: number
  transcriptObservations: Array<{ timestamp: number; speaker: string; excerpt: string }>
  historicalObservations: Array<{ noteId: string; sessionId: string; sessionNumber?: number; recordedAt: string; excerpt: string }>
  historyStatus: string
  historyReason: string | null
  historyReferences: Array<Record<string, unknown>>
  clinicalEvidenceReferences: Array<Record<string, unknown>>
  /** The camera-derived attention summary the recommendation was given. */
  attentionObservations: AttentionIndicators
  riskAssessment: Record<string, unknown>
  recommendedModuleId: string | null
  explanation: string
  model: string
  pipelineVersion: string
}

/** Persist one private, structured recommendation trace in its own document. */
export async function appendRecommendationRecord(
  sessionId: string,
  record: RecommendationTraceRecord
): Promise<string | null> {
  try {
    const ref = clinicalRef(sessionId).collection('recommendations').doc()
    await ref.set({ ...record, recordId: ref.id })
    return ref.id
  } catch (e) {
    logError('transcript-store: failed to persist recommendation trace', e)
    return null
  }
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
