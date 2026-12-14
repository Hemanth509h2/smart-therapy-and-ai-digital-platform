'use client'

// The session's spoken words: transcript lines (speech-to-text) and finished
// captions.
//
// They are stored encrypted, so the browser never writes them to Firestore
// itself (the rules refuse it). The therapist's browser queues them here and
// sends them to POST /api/sessions/:id/logs about once a second; the server
// encrypts and appends them (backend-express/src/routes/session-logs.ts).
// Reading goes the same way: useSessionLogs() watches the session doc only to
// learn THAT something was added, then fetches the new entries, decrypted,
// from GET /api/sessions/:id/logs. Only the session's therapist may do either.

import { useEffect, useState } from 'react'
import { doc, onSnapshot } from 'firebase/firestore'
import { db } from '@/lib/firestore'
import { apiFetch } from '@/lib/api'

export interface TranscriptLine {
  text: string
  speaker: 'therapist' | 'client' | 'unknown'
  timestamp: number
  sessionMinute: number
}

export interface StoredCaption {
  /** lk.segment_id — one per utterance. */
  id: string
  speaker: string
  text: string
  /** Source-language text when the caption is a translation; '' otherwise. */
  original: string
  at: number
}

// ---- Writing ----------------------------------------------------------------

const FLUSH_MS = 1000
const MAX_BATCH = 50 // the server's per-request cap
const MAX_QUEUED = 2000 // per session; past this the oldest unsent entries are dropped
const MAX_BACKOFF_MS = 30_000

interface Outbox {
  transcript: TranscriptLine[]
  captions: StoredCaption[]
  timer?: ReturnType<typeof setTimeout>
  sending: boolean
  backoff: number
}

const outboxes = new Map<string, Outbox>()
const sentCaptionIds = new Set<string>()

function outbox(sessionId: string): Outbox {
  let o = outboxes.get(sessionId)
  if (!o) {
    o = { transcript: [], captions: [], sending: false, backoff: 0 }
    outboxes.set(sessionId, o)
  }
  return o
}

function schedule(sessionId: string, o: Outbox, delay = FLUSH_MS) {
  if (o.timer || o.sending) return
  o.timer = setTimeout(() => {
    o.timer = undefined
    void flush(sessionId)
  }, delay)
}

function trim<T>(list: T[]): T[] {
  return list.length > MAX_QUEUED ? list.slice(-MAX_QUEUED) : list
}

// The server refuses a whole batch if one entry breaks its limits, so entries
// are fitted to them here (text 5000, caption id 200, speaker 120 characters).
const MAX_TEXT = 5000

/** Queue one transcript line for saving. Lines without a known speaker are skipped. */
export function queueTranscriptLine(sessionId: string, line: TranscriptLine) {
  const text = line.text.trim().slice(0, MAX_TEXT)
  if (!sessionId || !text || (line.speaker !== 'therapist' && line.speaker !== 'client')) return
  if (!Number.isFinite(line.timestamp)) return
  const o = outbox(sessionId)
  o.transcript = trim([...o.transcript, { ...line, text, sessionMinute: Number.isFinite(line.sessionMinute) ? line.sessionMinute : 0 }])
  schedule(sessionId, o)
}

/** Queue one finished caption for saving. Each segment is sent once per page load. */
export function queueCaption(sessionId: string, caption: StoredCaption) {
  const text = caption.text.trim().slice(0, MAX_TEXT)
  const id = String(caption.id).slice(0, 200)
  const key = `${sessionId}:${id}`
  if (!sessionId || !text || !id.trim() || sentCaptionIds.has(key) || !Number.isFinite(caption.at)) return
  sentCaptionIds.add(key)
  const o = outbox(sessionId)
  o.captions = trim([
    ...o.captions,
    {
      id,
      speaker: (caption.speaker || 'Speaker').trim().slice(0, 120) || 'Speaker',
      text,
      original: (caption.original || '').trim().slice(0, MAX_TEXT),
      at: caption.at,
    },
  ])
  schedule(sessionId, o)
}

async function flush(sessionId: string, leaving = false): Promise<void> {
  const o = outboxes.get(sessionId)
  if (!o || o.sending || (!o.transcript.length && !o.captions.length)) return
  o.sending = true
  const transcript = o.transcript.slice(0, MAX_BATCH)
  const captions = o.captions.slice(0, MAX_BATCH)
  let retry = false
  try {
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript, captions }),
      // Lets the request outlive the page; only when leaving (keepalive bodies are capped at 64 KB).
      keepalive: leaving,
    })
    if (res.ok) {
      o.backoff = 0
      refreshSoon(sessionId)
    } else if (res.status === 429 || res.status === 409 || res.status >= 500) {
      // Busy, not started yet, or the server can't encrypt right now: try again.
      retry = true
      console.warn(`[Session logs] Save failed (${res.status}); retrying.`)
    } else {
      // 400/401/403/404: retrying won't help (bad entry, no consent, not this
      // therapist's session). Drop the batch rather than block later ones.
      console.warn(`[Session logs] Save refused (${res.status}); dropping ${transcript.length + captions.length} entries.`)
    }
  } catch (e) {
    retry = true
    console.warn('[Session logs] Save failed (network); retrying.', e)
  }
  if (!retry) {
    o.transcript = o.transcript.slice(transcript.length)
    o.captions = o.captions.slice(captions.length)
  }
  o.sending = false
  if (o.transcript.length || o.captions.length) {
    o.backoff = retry ? Math.min(MAX_BACKOFF_MS, Math.max(2000, o.backoff * 2)) : 0
    schedule(sessionId, o, retry ? o.backoff : o.transcript.length >= MAX_BATCH || o.captions.length >= MAX_BATCH ? 0 : FLUSH_MS)
  } else {
    outboxes.delete(sessionId)
  }
}

if (typeof window !== 'undefined') {
  // Best effort on leaving the page: send what's queued (keepalive request).
  window.addEventListener('pagehide', () => {
    for (const id of outboxes.keys()) void flush(id, true)
  })
}

// ---- Reading ----------------------------------------------------------------

// At most one fetch per session this often; new entries arrive in between.
const MIN_FETCH_GAP_MS = 3000

export interface SessionLogsState {
  transcript: TranscriptLine[]
  captions: StoredCaption[]
  /** True until the first fetch answers. */
  loading: boolean
  error: string
}

interface Reader {
  state: SessionLogsState
  offsets: { transcript: number; captions: number }
  listeners: Set<(s: SessionLogsState) => void>
  unsubscribe?: () => void
  signature: string
  timer?: ReturnType<typeof setTimeout>
  fetching: boolean
  again: boolean
  lastFetch: number
}

const readers = new Map<string, Reader>()
const EMPTY: SessionLogsState = { transcript: [], captions: [], loading: true, error: '' }

function publish(r: Reader, next: Partial<SessionLogsState>) {
  r.state = { ...r.state, ...next }
  for (const l of r.listeners) l(r.state)
}

function refreshSoon(sessionId: string) {
  const r = readers.get(sessionId)
  if (!r || r.timer) return
  if (r.fetching) {
    r.again = true
    return
  }
  const wait = Math.max(0, r.lastFetch + MIN_FETCH_GAP_MS - Date.now())
  r.timer = setTimeout(() => {
    r.timer = undefined
    void load(sessionId, r)
  }, wait)
}

const lineKey = (l: TranscriptLine) => `${l.timestamp}|${l.speaker}|${l.text}`

async function load(sessionId: string, r: Reader): Promise<void> {
  r.fetching = true
  r.lastFetch = Date.now()
  try {
    const qs = `transcriptFrom=${r.offsets.transcript}&captionsFrom=${r.offsets.captions}`
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/logs?${qs}`, { cache: 'no-store' })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      publish(r, {
        loading: false,
        error:
          res.status === 403
            ? "Only this session's therapist can see its transcript and captions."
            : typeof body?.error === 'string'
              ? body.error
              : 'Could not load the transcript.',
      })
      return
    }
    const totals = body.totals ?? {}
    const tTotal = Number(totals.transcript) || 0
    const cTotal = Number(totals.captions) || 0
    // Fewer stored than we've already read: the logs were cleared. Start over.
    if (tTotal < r.offsets.transcript || cTotal < r.offsets.captions) {
      r.offsets = { transcript: 0, captions: 0 }
      publish(r, { transcript: [], captions: [] })
      r.again = true
      return
    }
    const newLines: TranscriptLine[] = Array.isArray(body.transcript) ? body.transcript : []
    const newCaptions: StoredCaption[] = Array.isArray(body.captions) ? body.captions : []
    r.offsets = { transcript: tTotal, captions: cTotal }

    const seen = new Set(r.state.transcript.map(lineKey))
    const transcript = [...r.state.transcript]
    for (const l of newLines) {
      if (typeof l?.text !== 'string' || seen.has(lineKey(l))) continue
      seen.add(lineKey(l))
      transcript.push(l)
    }
    const byId = new Map(r.state.captions.map((c) => [c.id, c]))
    for (const c of newCaptions) if (c && typeof c.text === 'string') byId.set(String(c.id), c)
    publish(r, {
      loading: false,
      error: '',
      transcript,
      captions: Array.from(byId.values()).sort((a, b) => a.at - b.at),
    })
  } catch {
    publish(r, { loading: false, error: 'Could not load the transcript. Check your connection.' })
  } finally {
    r.fetching = false
    if (r.again) {
      r.again = false
      refreshSoon(sessionId)
    }
  }
}

function openReader(sessionId: string): Reader {
  const r: Reader = {
    state: EMPTY,
    offsets: { transcript: 0, captions: 0 },
    listeners: new Set(),
    signature: '',
    fetching: false,
    again: false,
    lastFetch: 0,
  }
  readers.set(sessionId, r)
  // The doc holds the logs encrypted; it's watched only for "something changed".
  r.unsubscribe = onSnapshot(
    doc(db, 'sessions', sessionId),
    (snap) => {
      const d = snap.data() ?? {}
      const updated = d.transcriptLastUpdated?.toMillis?.() ?? 0
      const sig = `${Array.isArray(d.transcript) ? d.transcript.length : 0}:${Array.isArray(d.captions) ? d.captions.length : 0}:${updated}`
      if (sig === r.signature) return
      r.signature = sig
      refreshSoon(sessionId)
    },
    () => publish(r, { loading: false, error: 'Could not load the transcript.' })
  )
  return r
}

/** The session's transcript and captions, decrypted, oldest first, kept live.
 *  For the session's therapist; anyone else gets an error message. */
export function useSessionLogs(sessionId: string): SessionLogsState {
  const [state, setState] = useState<SessionLogsState>(() => readers.get(sessionId)?.state ?? EMPTY)

  useEffect(() => {
    if (!sessionId) return
    const r = readers.get(sessionId) ?? openReader(sessionId)
    r.listeners.add(setState)
    setState(r.state)
    return () => {
      r.listeners.delete(setState)
      if (r.listeners.size === 0) {
        r.unsubscribe?.()
        clearTimeout(r.timer)
        readers.delete(sessionId)
      }
    }
  }, [sessionId])

  return state
}
