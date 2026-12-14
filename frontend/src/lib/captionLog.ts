'use client'

// Stored captions for a session.
//
// Live captions (Sarvam in the browser, or the translation agent) used to exist
// only on screen for a few seconds. The therapist's browser also saves each
// finished caption, so the Captions popup can show the whole conversation and
// it survives a reload. Captions hold the same speech as the transcript, so
// they are stored the same way: encrypted by the server, sent and read through
// the API (lib/sessionLogs.ts), and cleared with the transcript by retention.

import { queueCaption, useSessionLogs, type StoredCaption } from '@/lib/sessionLogs'

export type { StoredCaption }

/** Save one caption. Each segment is sent once per page load. */
export function saveCaption(sessionId: string, caption: StoredCaption): void {
  queueCaption(sessionId, caption)
}

/** Every stored caption for the session, oldest first, kept live. */
export function useCaptionLog(sessionId: string): { captions: StoredCaption[]; error: string } {
  const { captions, error } = useSessionLogs(sessionId)
  return { captions, error }
}
