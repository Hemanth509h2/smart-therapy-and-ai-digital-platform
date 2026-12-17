'use client'

// "Live captions": the speech-to-text switch for the whole call. Set by the
// therapist in the Captions popup and followed by both screens.
//
// Off stops speech-to-text completely, not just the subtitle bar: no audio goes
// to the transcription service or the translation agent, no new lines reach the
// Captions popup, and AI Notes, insights and the Call Plan get no transcript
// while it is off.
//
// Stored at liveSessions/{id}.moduleState.captionsOnVideo, like the translation
// settings (lib/translation.ts). Missing = on, so captions run unless the
// therapist turns them off.

import { useEffect, useState } from 'react'
import { doc, onSnapshot, updateDoc } from 'firebase/firestore'
import { db } from '@/lib/firestore'

/** null until the first read, so a call where captions are off never starts
 *  speech-to-text for a moment while the setting loads. */
export function useCaptionsOnVideo(sessionId: string): boolean | null {
  const [on, setOn] = useState<boolean | null>(null)

  useEffect(() => {
    if (!sessionId) return
    const unsub = onSnapshot(doc(db, 'liveSessions', sessionId), (snap) => {
      setOn(!snap.exists() || snap.data()?.moduleState?.captionsOnVideo !== false)
    }, () => setOn(true)) // unreadable: fall back to the default, on
    return () => unsub()
  }, [sessionId])

  return on
}

/** Therapist-only write. Rules already restrict moduleState writes to members. */
export async function writeCaptionsOnVideo(sessionId: string, on: boolean): Promise<void> {
  try {
    await updateDoc(doc(db, 'liveSessions', sessionId), {
      'moduleState.captionsOnVideo': on,
      'timestamps.updatedAt': new Date().toISOString(),
    })
  } catch {
    // Non-fatal: the switch reverts on the next snapshot.
  }
}
