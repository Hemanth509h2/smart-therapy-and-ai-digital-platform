'use client'
import { addDoc, collection, serverTimestamp } from 'firebase/firestore'
import { db } from '@/lib/firestore'

/**
 * The session diary: `sessions/{sessionId}/rawSessionLog`.
 *
 * A time-series of everything observed during a session, one document per
 * entry, ordered by server timestamp so entries from independent producers
 * (transcription, attention scoring) can be read back interleaved.
 *
 * WHY A SUBCOLLECTION, not an array field on the session doc:
 * the rest of Staad keeps time-series data in arrays on `sessions/{id}`
 * (`transcript`, `moduleEvents`; `therapistNotes` on its private/clinical
 * subdocument) via `arrayUnion`. That
 * pattern does not extend here. Attention samples land every 5-10s for the
 * whole session, and `arrayUnion` rewrites the ENTIRE document on every write
 * — cost and contention grow with session length, and Firestore's 1MB
 * document ceiling becomes a hard cap on session duration. A subcollection
 * makes each write O(1) and unbounded.
 *
 * Only attention entries are written here, and the Firestore rules refuse any
 * other type. Transcript text must NOT be written here: it is stored
 * encrypted by the server in the `transcript` array on `sessions/{id}`
 * (lib/sessionLogs.ts -> POST /api/sessions/:id/logs).
 */

type SessionLogEntryType = 'attention'


/**
 * Append one attention score to the diary.
 *
 * `score` must already be a whole number in 0-100; it is clamped and rounded
 * defensively so a bad sample can never poison the stored series.
 *
 * Only the resulting NUMBER is written. No frame, landmark set, or image data
 * is persisted or transmitted anywhere — that is the privacy contract of this
 * feature. This function is the only place the browser persists attention
 * data. The only other egress is the numeric summary sent with an Analyse
 * request (useAttentionScoring getSummary -> POST /api/ai-insight), also
 * numbers only; the server keeps that summary, checked and clamped, with the
 * insight it informed (clinical doc `aiInsight.attentionIndicators` and the
 * `recommendations` trace's `attentionObservations`).
 */
export async function appendAttentionEntry(
  sessionId: string,
  score: number
): Promise<void> {
  const safe = Math.max(0, Math.min(100, Math.round(score)))
  await addDoc(collection(db, 'sessions', sessionId, 'rawSessionLog'), {
    timestamp: serverTimestamp(),
    type: 'attention' satisfies SessionLogEntryType,
    value: safe,
  })
}
