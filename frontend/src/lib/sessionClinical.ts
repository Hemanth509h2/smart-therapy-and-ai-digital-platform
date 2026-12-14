'use client'

// Professional-only session data: `sessions/{id}/private/clinical`.
//
// The parent `sessions/{id}` doc is readable by everyone in the session,
// including the client and admitted guests, so the therapist's in-call notes,
// the call plan, the copilot's insight and its risk events live in this
// subdocument instead. firestore.rules let only the session's own therapist
// read it, and write `therapistNotes` (append-only) and `callPlan`; the rest is
// written by the server.

import { arrayUnion, doc, serverTimestamp, setDoc } from 'firebase/firestore'
import { db } from '@/lib/firestore'
import type { CallPlan } from '@/lib/callPlan'

export function clinicalDoc(sessionId: string) {
  return doc(db, 'sessions', sessionId, 'private', 'clinical')
}

/** Append one in-call note. Creates the doc on the first note. */
export function saveTherapistNote(sessionId: string, content: string) {
  return setDoc(
    clinicalDoc(sessionId),
    {
      therapistNotes: arrayUnion({ content, timestamp: new Date().toISOString() }),
      therapistNotesLastUpdated: serverTimestamp(),
    },
    { merge: true }
  )
}

/** Save (replace) this call's plan. */
export function saveCallPlan(sessionId: string, plan: CallPlan) {
  // mergeFields replaces callPlan as a whole (a plain merge would deep-merge
  // the map and keep stale keys) and leaves the other fields alone.
  return setDoc(clinicalDoc(sessionId), { callPlan: plan }, { mergeFields: ['callPlan'] })
}
