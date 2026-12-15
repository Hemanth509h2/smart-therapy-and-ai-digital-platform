'use client'
import { useEffect, useRef, useCallback, useState } from 'react'
import { Track, RoomEvent, type LocalParticipant, type RemoteParticipant } from 'livekit-client'
import { useSessionRoom } from '@/components/StaadVideo'
import type { TranscriptChunk } from '@/lib/rag/types'
import { apiFetch } from '@/lib/api';
import { queueTranscriptLine } from '@/lib/sessionLogs';
import { apiErrorMessage, caughtErrorMessage } from '@/lib/apiError';
import {
  STT_SAMPLE_RATE,
  STT_STREAM_PARAMS,
  buildAudioMessage,
  buildCaptionAttributes,
  buildTranslateControl,
  parseSarvamMessage,
} from '@/lib/stt/sarvam'

const TRANSCRIPTION_TOPIC = 'lk.transcription'

interface UseSessionTranscriptionOptions {
  sessionId: string
  enabled: boolean
  userRole: 'therapist' | 'client'
  /**
   * Live translation: the language each speaker's lines are translated into
   * (what the OTHER participant reads). null = English captions only. Changes
   * apply to open streams at once, without reconnecting them.
   */
  translateTo?: { therapist: string | null; client: string | null }
}

interface TranscriptionState {
  isRecording: boolean
  /** Why captions aren't running right now, in words for the therapist. */
  error: string | null
  /** True when `error` won't fix itself (captions are not being retried). */
  stopped: boolean
  chunkCount: number
}

// One independent Sarvam pipeline per participant audio track. Because each
// track belongs to a known participant, we tag the speaker directly instead of
// relying on probabilistic diarization.
interface Pipe {
  ws: WebSocket
  ctx: AudioContext
  source: MediaStreamAudioSourceNode
  processor: ScriptProcessorNode
  track: MediaStreamTrack
  speaker: TranscriptChunk['speaker']
  closing: boolean
  openedAt: number
}

// The STT relay in the Python AI service (ai/, stt package; port 4100 locally). It holds the Sarvam
// key and checks the signed token minted by the backend's /api/stt-token.
const STT_RELAY_URL = process.env.NEXT_PUBLIC_STT_RELAY_URL || 'http://localhost:4100'

function buildProxyUrl(sessionId: string, speaker: string, token: string, translateTo: string | null): string {
  const url = new URL('/sarvam-stream', STT_RELAY_URL)
  // Ensure wss:// or ws://
  url.protocol = url.protocol.replace('http', 'ws')
  
  for (const [k, v] of Object.entries(STT_STREAM_PARAMS)) url.searchParams.set(k, v)
  url.searchParams.set('sid', sessionId)
  url.searchParams.set('speaker', speaker)
  if (token) url.searchParams.set('token', token)
  // Read by the relay only, never forwarded to Sarvam (ai/stt/translate.py).
  if (translateTo && translateTo !== 'en') url.searchParams.set('translate_to', translateTo)
  
  return url.toString()
}

// A slow relay (deploy/restart, network, Sarvam handshake) or a failed token
// request must not end transcription for the rest of the call. Each connect
// attempt gets a deadline, and a pipe that fails or drops keeps retrying
// (capped backoff) for as long as transcription is on.
const CONNECT_TIMEOUT_MS = 20_000
const MAX_BACKOFF_MS = 15_000
// A pipe that stayed open this long was healthy; its next drop retries from 1s.
const STABLE_PIPE_MS = 30_000
// How often the pipes are checked against the mics actually in the call. LiveKit
// swaps the underlying track (headset unplugged, device changed, reconnect)
// without a room event, and stopping the old track fires no 'ended' either.
const MIC_CHECK_MS = 3_000
// The relay accepts a socket before it refuses it, so an open pipe only clears
// the error once it has survived this long.
const OPEN_SETTLE_MS = 2_000
const RECONNECTING = 'Live captions lost their connection. Reconnecting…'

export function useSessionTranscription({
  sessionId,
  enabled,
  userRole,
  translateTo,
}: UseSessionTranscriptionOptions) {
  const translateRef = useRef(translateTo)
  translateRef.current = translateTo
  const targetFor = (speaker: TranscriptChunk['speaker']): string | null =>
    (speaker === 'therapist' ? translateRef.current?.therapist : translateRef.current?.client) ?? null
  const { room } = useSessionRoom()
  const pipesRef = useRef<Map<string, Pipe>>(new Map())
  const startTimeRef = useRef<number>(0)
  const startedRef = useRef(false)
  const pendingRef = useRef<Set<string>>(new Set())
  const retriesRef = useRef<Map<string, number>>(new Map())
  const retryTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  // Pipes that failed for a reason retrying won't fix; not reopened.
  const blockedRef = useRef<Set<string>>(new Set())
  // One entry per pipe, so one speaker reconnecting doesn't hide the other's error.
  const errorsRef = useRef<Map<string, string>>(new Map())
  const syncMicsRef = useRef<() => void>(() => {})
  const [state, setState] = useState<TranscriptionState>({
    isRecording: false,
    error: null,
    stopped: false,
    chunkCount: 0,
  })
  const setPipeError = useCallback((key: string, message: string | null, permanent = false) => {
    if (message) errorsRef.current.set(key, message)
    else errorsRef.current.delete(key)
    if (permanent) blockedRef.current.add(key)
    // A permanent failure is the one worth showing when there are several.
    const blocked = Array.from(blockedRef.current).find((k) => errorsRef.current.has(k))
    const error = (blocked ? errorsRef.current.get(blocked) : Array.from(errorsRef.current.values())[0]) ?? null
    setState((s) => (s.error === error && s.stopped === !!blocked ? s : { ...s, error, stopped: !!blocked }))
  }, [])
  const shouldRun = enabled && userRole === 'therapist'

  const writeChunk = useCallback(
    async (text: string, speaker: TranscriptChunk['speaker']) => {
      const clean = text.trim()
      if (!clean) return
      const chunk: TranscriptChunk = {
        text: clean,
        speaker,
        timestamp: Date.now(),
        sessionMinute: Math.floor((Date.now() - startTimeRef.current) / 60000),
        isFinal: true,
      }
      // Saved encrypted by the server, in batches (lib/sessionLogs.ts).
      queueTranscriptLine(sessionId, {
        text: chunk.text,
        speaker: chunk.speaker,
        timestamp: chunk.timestamp,
        sessionMinute: chunk.sessionMinute,
      })
      setState((s) => ({ ...s, chunkCount: s.chunkCount + 1 }))
    },
    [sessionId]
  )

  const publishCaption = useCallback(
    async (
      text: string,
      speaker: TranscriptChunk['speaker'],
      segmentId: string,
      translation?: { text: string; language: string }
    ) => {
      const english = text.trim()
      if (!english || !room) return

      // With live translation the caption is the translated line, and the
      // English one rides along as the original (the "show original" toggle).
      const clean = translation?.text || english
      const attributes = buildCaptionAttributes(speaker, english, segmentId, translation?.language ?? 'en')

      // Text streams are not looped back to the sender in every LiveKit client
      // path, so update this browser directly and also publish for the peer.
      window.dispatchEvent(
        new CustomEvent('staad:caption', {
          detail: { text: clean, attributes },
        })
      )

      try {
        await room.localParticipant.sendText(clean, {
          topic: TRANSCRIPTION_TOPIC,
          attributes,
        })
      } catch (e) {
        console.warn('[Transcription] Caption publish failed:', e)
      }
    },
    [room]
  )

  const stopPipe = useCallback((key: string) => {
    pendingRef.current.delete(key)
    const pipe = pipesRef.current.get(key)
    if (!pipe) return
    pipe.closing = true
    pipe.processor.onaudioprocess = null
    pipe.ws.onopen = pipe.ws.onmessage = pipe.ws.onerror = pipe.ws.onclose = null
    pipe.track.onended = null
    try { pipe.processor.disconnect() } catch {}
    try { pipe.source.disconnect() } catch {}
    // Closing the context does NOT stop the MediaStreamTrack, which stays
    // owned by LiveKit and keeps feeding the call.
    try { pipe.ctx.close() } catch {}
    try { pipe.ws.close() } catch {}
    pipesRef.current.delete(key)
    if (pipesRef.current.size === 0) setState((s) => ({ ...s, isRecording: false }))
  }, [])

  // Reopen a pipe after a failed connect or a drop, while transcription is on.
  // syncMics picks the mic track up fresh: it may have been replaced meanwhile.
  const scheduleRetry = useCallback(
    (key: string) => {
      if (!startedRef.current) return
      const attempt = (retriesRef.current.get(key) ?? 0) + 1
      retriesRef.current.set(key, attempt)
      setPipeError(key, RECONNECTING)
      clearTimeout(retryTimersRef.current.get(key))
      retryTimersRef.current.set(
        key,
        setTimeout(() => {
          retryTimersRef.current.delete(key)
          syncMicsRef.current()
        }, Math.min(1000 * 2 ** (attempt - 1), MAX_BACKOFF_MS))
      )
    },
    [setPipeError]
  )

  // Open a Sarvam socket + audio graph for one participant track.
  const startPipe = useCallback(
    async (key: string, track: MediaStreamTrack, speaker: TranscriptChunk['speaker']) => {
      // Reserve the key synchronously: the token fetch below is async, so
      // checking only pipesRef would let two callers race into duplicate pipes.
      if (pipesRef.current.has(key) || pendingRef.current.has(key)) return
      pendingRef.current.add(key)

      // The relay verifies this token when its STT_TOKEN_SECRET is set.
      // Dev without a secret may proceed tokenless; production may not.
      let token = ''
      // 401/403/404 (signed out, not this session's therapist) and 402 (the
      // plan's transcription minutes are used up) won't fix themselves;
      // anything else (5xx, timeout, network) is retried.
      let permanent = false
      try {
        const { auth } = await import('@/lib/firebase')
        // After a refresh Firebase restores the login asynchronously; asking
        // for the token before that returns nothing and the request fails.
        await auth.authStateReady?.()
        const idToken = await auth.currentUser?.getIdToken()
        const res = await apiFetch(`/api/stt-token?sessionId=${sessionId}`, {
          headers: { Authorization: `Bearer ${idToken}` },
          // A hung request would leave this pipe pending (and silent) forever.
          signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
        })
        if (!res.ok) {
          permanent = res.status === 401 || res.status === 402 || res.status === 403 || res.status === 404
          throw new Error(await apiErrorMessage(res, 'start live transcription'))
        }
        const data = await res.json()
        token = data.token
      } catch (err) {
        // A refusal (e.g. minutes used up) is final in dev too: going on without
        // a token would only turn it into an unexplained "Unauthorized".
        if (permanent || process.env.NODE_ENV === 'production') {
          console.error('[Transcription] Failed to get token:', err)
          // Stopped while the token was being fetched: nothing to retry.
          if (!pendingRef.current.delete(key)) return
          if (permanent) setPipeError(key, caughtErrorMessage(err, 'start live transcription'), true)
          else scheduleRetry(key)
          return
        }
        console.warn('[Transcription] No STT token (dev): continuing without one')
      }
      // Stopped (or track ended) while the token was being fetched.
      if (!pendingRef.current.has(key) || track.readyState === 'ended') {
        pendingRef.current.delete(key)
        return
      }
      pendingRef.current.delete(key)

      let ctx: AudioContext | undefined
      let source: MediaStreamAudioSourceNode
      let processor: ScriptProcessorNode
      let ws: WebSocket
      try {
        ctx = new AudioContext({ sampleRate: STT_SAMPLE_RATE })
        source = ctx.createMediaStreamSource(new MediaStream([track]))
        processor = ctx.createScriptProcessor(4096, 1, 1)
        ws = new WebSocket(buildProxyUrl(sessionId, speaker, token, targetFor(speaker)))
      } catch (err) {
        // This browser can't capture the audio (or the relay URL is invalid).
        console.error('[Transcription] Could not set up audio capture:', err)
        ctx?.close().catch(() => {})
        setPipeError(key, "Live captions couldn't start in this browser. Try the latest Chrome or Edge.", true)
        return
      }
      const pipe: Pipe = { ws, ctx, source, processor, track, speaker, closing: false, openedAt: 0 }

      // A handshake that hangs never fires onclose by itself; closing it here
      // does (code 1006), which hands it to the retry below.
      const connectTimer = setTimeout(() => {
        if (ws.readyState === WebSocket.CONNECTING) {
          console.warn(`[Transcription] Connect timed out (${speaker})`)
          ws.close()
        }
      }, CONNECT_TIMEOUT_MS)

      processor.onaudioprocess = (e) => {
        if (ws.readyState !== WebSocket.OPEN) return
        ws.send(buildAudioMessage(e.inputBuffer.getChannelData(0)))
      }

      ws.onopen = () => {
        clearTimeout(connectTimer)
        pipe.openedAt = Date.now()
        // The target may have changed while this socket was connecting.
        try { ws.send(buildTranslateControl(targetFor(speaker))) } catch {}
        if (pipe.ctx.state === 'suspended') pipe.ctx.resume().catch(() => {})
        source.connect(processor)
        processor.connect(pipe.ctx.destination)
        setState((s) => ({ ...s, isRecording: true }))
        setTimeout(() => {
          if (pipesRef.current.get(key) === pipe) setPipeError(key, null)
        }, OPEN_SETTLE_MS)
        console.log(`[Transcription] Pipe open (${speaker})`)
      }

      ws.onmessage = (event) => {
        const msg = parseSarvamMessage(event.data)
        if (msg.kind === 'error') {
          console.warn(`[Transcription] Service error (${speaker}):`, msg.code ?? '')
          setPipeError(key, 'The transcription service reported a problem. Live captions may be missing lines.')
          return
        }
        if (msg.kind !== 'transcript') return
        setPipeError(key, null) // lines are arriving again
        // Fresh segment id per message. Sarvam's request_id is not documented as
        // unique per utterance, so it must not drive dedupe or the overlay's
        // replace-by-segment-id (that dropped every caption after the first).
        const segmentId = `${speaker}-${Date.now()}-${Math.random().toString(36).slice(2)}`
        console.log(`[Transcription] Caption received (${speaker}, ${msg.text.length} chars)`)
        // Caption first: a Firestore failure must never suppress the UI.
        publishCaption(msg.text, speaker, segmentId, msg.translation)
        // The transcript record stays English, translated or not.
        writeChunk(msg.text, speaker)
      }

      ws.onclose = (ev) => {
        clearTimeout(connectTimer)
        if (pipe.closing) return
        console.log(`[Transcription] Pipe closed (${speaker}) code=${ev.code}`)
        stopPipe(key)
        // Auth/config failures will not fix themselves; everything else is
        // retried. Without a token (dev: the token request failed) a refusal is
        // expected, and the next attempt asks for a token again.
        const reason = ev.reason || ''
        if (/STT not configured/i.test(reason) || (token && /not configured|auth/i.test(reason))) {
          console.error(`[Transcription] Refused (${speaker}): ${reason}`)
          setPipeError(key, "Live captions stopped: the transcription service isn't set up correctly. Ask an admin to check it.", true)
          return
        }
        // Reset the backoff only after a stable pipe, so a relay that accepts
        // and then drops at once doesn't retry every second.
        if (pipe.openedAt && Date.now() - pipe.openedAt > STABLE_PIPE_MS) retriesRef.current.delete(key)
        scheduleRetry(key)
      }

      // Track ended (mic unpublished or unplugged): tear the pipe down without
      // touching the track. syncMics opens a new one when a live mic is back.
      track.onended = () => stopPipe(key)

      pipesRef.current.set(key, pipe)
    },
    [writeChunk, publishCaption, sessionId, stopPipe, scheduleRetry, setPipeError]
  )

  // Make the pipes match the mics in the call: open missing ones, and move a
  // pipe whose mic track was replaced to the new track (the old one is silent).
  // Safe to call any time; startPipe de-dupes by key. The local mic (therapist)
  // is often published a beat AFTER room.state flips to 'connected'.
  const syncMics = useCallback(() => {
    if (!room || !startedRef.current) return
    const sync = (
      key: string,
      participant: LocalParticipant | RemoteParticipant,
      speaker: TranscriptChunk['speaker']
    ) => {
      const track = participant.getTrackPublication(Track.Source.Microphone)?.track?.mediaStreamTrack
      if (!track || track.readyState === 'ended') return
      const pipe = pipesRef.current.get(key)
      if (pipe?.track === track) {
        // The browser can suspend audio when the output device changes.
        if (pipe.ws.readyState === WebSocket.OPEN && pipe.ctx.state === 'suspended') pipe.ctx.resume().catch(() => {})
        return
      }
      if (pipe) {
        console.log(`[Transcription] Microphone changed (${speaker}); reconnecting captions to it`)
        stopPipe(key)
      }
      if (blockedRef.current.has(key) || retryTimersRef.current.has(key)) return
      startPipe(key, track, speaker)
    }
    // This hook only runs in the therapist browser: local = therapist, remote = client(s).
    sync('local', room.localParticipant, 'therapist')
    room.remoteParticipants.forEach((p) => sync(p.identity, p, 'client'))
  }, [room, startPipe, stopPipe])
  syncMicsRef.current = syncMics

  const stopTranscription = useCallback(() => {
    for (const key of Array.from(pipesRef.current.keys())) stopPipe(key)
    pendingRef.current.clear()
    retriesRef.current.clear()
    blockedRef.current.clear()
    errorsRef.current.clear()
    for (const timer of Array.from(retryTimersRef.current.values())) clearTimeout(timer)
    retryTimersRef.current.clear()
    startedRef.current = false
    setState((s) => ({ ...s, isRecording: false, error: null, stopped: false }))
    console.log('[Transcription] Stopped')
  }, [stopPipe])

  const startTranscription = useCallback(() => {
    if (!shouldRun || !room || startedRef.current) return
    startedRef.current = true
    startTimeRef.current = Date.now()

    syncMics()
  }, [shouldRun, room, syncMics])

  // Pick up mics that arrive or change after we start. The events make it
  // quick; the interval catches the swaps LiveKit doesn't announce.
  useEffect(() => {
    if (!shouldRun || !room) return
    const onLeft = (participant: RemoteParticipant) => {
      const key = participant.identity
      stopPipe(key)
      clearTimeout(retryTimersRef.current.get(key))
      retryTimersRef.current.delete(key)
      retriesRef.current.delete(key)
      blockedRef.current.delete(key)
      setPipeError(key, null)
    }
    room.on(RoomEvent.TrackSubscribed, syncMics)
    room.on(RoomEvent.LocalTrackPublished, syncMics)
    room.on(RoomEvent.ParticipantDisconnected, onLeft)
    const timer = setInterval(syncMics, MIC_CHECK_MS)
    return () => {
      room.off(RoomEvent.TrackSubscribed, syncMics)
      room.off(RoomEvent.LocalTrackPublished, syncMics)
      room.off(RoomEvent.ParticipantDisconnected, onLeft)
      clearInterval(timer)
    }
  }, [shouldRun, room, syncMics, stopPipe, setPipeError])

  useEffect(() => {
    if (!shouldRun || !room || room.state !== 'connected') {
      console.log(
        `[Transcription] Not starting: consentEnabled=${enabled} role=${userRole} room=${room ? room.state : 'none'}`
      )
      return
    }
    startTranscription()
    return () => { stopTranscription() }
  }, [shouldRun, room?.state, startTranscription, stopTranscription])

  useEffect(() => {
    return () => stopTranscription()
  }, [stopTranscription])

  // A language change mid-call reaches the open streams as a control message
  // to the relay. Pipes opened later read the current value in buildProxyUrl.
  const therapistTarget = translateTo?.therapist ?? null
  const clientTarget = translateTo?.client ?? null
  useEffect(() => {
    for (const pipe of Array.from(pipesRef.current.values())) {
      if (pipe.ws.readyState !== WebSocket.OPEN) continue
      try {
        pipe.ws.send(buildTranslateControl(pipe.speaker === 'therapist' ? therapistTarget : clientTarget))
      } catch {
        /* closing; the reopened pipe picks the target up from its URL */
      }
    }
  }, [therapistTarget, clientTarget])

  return {
    ...state,
    stop: stopTranscription,
    start: startTranscription,
  }
}
