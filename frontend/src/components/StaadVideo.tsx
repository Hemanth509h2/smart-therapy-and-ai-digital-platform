'use client'
import {
  LiveKitRoom,
  RoomAudioRenderer,
} from '@livekit/components-react'
import { apiFetch } from '@/lib/api';
import { setVoiceAllowed } from '@/lib/voice/staadVoice';
import { apiErrorMessage, networkErrorMessage } from '@/lib/apiError';

// The server refused the video token (the message says why).
class TokenError extends Error {}
import { toast } from '@/components/practice/ui';
import { useDeviceChoice } from '@/components/session/DeviceConsent';
import {
  DeviceIssueNotice,
  DeviceIssuesCtx,
  useDeviceIssueState,
} from '@/components/session/mediaDevices';
import '@livekit/components-styles'
import {
  ConnectionState,
  DisconnectReason,
  MediaDeviceFailure,
  Room,
  RoomEvent,
  Track,
  VideoPresets,
  type LocalTrackPublication,
  type RoomOptions,
} from 'livekit-client'
import { useEffect, useRef, useState, useMemo, useCallback, createContext, useContext } from 'react'

// Video quality policy (see Smart_Therapy_Video_Quality_Report):
//  - Capture and publish at most 720p / 30fps. A 1080p camera is capped to 720p;
//    a 480p camera sends what it has (we never upscale).
//  - Simulcast publishes 720p + 360p + 180p layers so each viewer can get the
//    one that fits their network and tile size.
//  - adaptiveStream: each viewer only downloads the layer matching how big the
//    video is on screen (the small participants popup no longer pulls full 720p),
//    and pauses video that isn't visible.
//  - dynacast: the sender stops encoding layers nobody is watching, saving CPU
//    and upload bandwidth on the patient's device.
// These are written out explicitly so a livekit-client upgrade can't silently
// change them.
// The LiveKit server address, baked in at build time. Strip surrounding
// quotes and spaces: a build variable entered as "wss://..." in a hosting
// dashboard (Cloudflare keeps the quotes, a .env file drops them) otherwise
// makes the room fail with "Failed to construct 'URL': Invalid URL".
const LIVEKIT_URL = (process.env.NEXT_PUBLIC_LIVEKIT_URL ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();

const ROOM_OPTIONS: RoomOptions = {
  adaptiveStream: true,
  dynacast: true,
  videoCaptureDefaults: {
    resolution: VideoPresets.h720.resolution, // 1280x720 @ 30fps (ideal, browser may give less)
  },
  publishDefaults: {
    simulcast: true,
    // 720p top layer at 2.5 Mbps (LiveKit's preset is 1.7 Mbps). Webcams in
    // indoor/low light produce noisy frames that eat bitrate; the extra headroom
    // keeps faces sharp on the doctor's large screen. Simulcast + adaptiveStream
    // still drop to the 360p/180p layers when a network can't carry it.
    videoEncoding: { maxBitrate: 2_500_000, maxFramerate: 30 },
    videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
    // When bandwidth/CPU is short, lower the frame rate before the resolution:
    // in therapy a clear face matters more than perfectly smooth motion.
    degradationPreference: 'maintain-resolution',
  },
}

// Logs what the camera can do vs. what was actually captured, so a blurry
// video can be traced to the device (e.g. a 480p webcam) rather than the network.
function logCameraCapture(pub: LocalTrackPublication) {
  if (pub.source !== Track.Source.Camera) return
  const mst = pub.track?.mediaStreamTrack
  if (!mst) return
  const s = mst.getSettings()
  const caps = typeof mst.getCapabilities === 'function' ? mst.getCapabilities() : undefined
  const maxW = caps?.width && 'max' in caps.width ? caps.width.max : undefined
  const maxH = caps?.height && 'max' in caps.height ? caps.height.max : undefined
  console.info(
    `[video] camera capture ${s.width}x${s.height} @ ${Math.round(s.frameRate ?? 0)}fps` +
      (maxW && maxH ? ` (camera max ${maxW}x${maxH})` : '') +
      ((s.height ?? 0) < 720 ? ' — below 720p: device/browser limit, not upscaled' : '')
  )
}

interface StaadVideoProps {
  sessionId: string
  userName: string
  role: 'therapist' | 'client'
  /** Language this participant SPEAKS — selects the STT model for their audio. */
  sourceLang?: string
  /** Language this participant READS — the language their captions arrive in. */
  targetLang?: string
  /** Shown to a client while the therapist hasn't joined yet. */
  waitingScreen?: React.ReactNode
  /** The other participant's name. No longer shown (the "Before you join" step was removed). */
  peerName?: string
  children: React.ReactNode
}

interface RoomContextValue {
  disconnect: () => void
  room: Room | null
}

const RoomCtx = createContext<RoomContextValue>({ disconnect: () => {}, room: null })

export const useSessionRoom = () => useContext(RoomCtx)

/** Hides the session's call from what it wraps: modules previewed in the
 *  module picker (ModuleLivePreview) must never send to the real call. */
export function DetachedFromSessionRoom({ children }: { children: React.ReactNode }) {
  return <RoomCtx.Provider value={DETACHED}>{children}</RoomCtx.Provider>
}
const DETACHED: RoomContextValue = { disconnect: () => {}, room: null }

export default function StaadVideo({
  sessionId,
  userName,
  role,
  sourceLang,
  targetLang,
  waitingScreen,
  children,
}: StaadVideoProps) {
  // Everyone joins with camera and microphone on (DeviceConsent.tsx).
  const { choice: devices } = useDeviceChoice()
  const [token, setToken] = useState<string>('')
  const [error, setError] = useState('')
  // Client only: the backend withholds the token until the therapist is in the room.
  const [waiting, setWaiting] = useState(false)

  // Bumped by "Try again" (token error) and "Rejoin" (lost connection) to
  // fetch a fresh token.
  const [attempt, setAttempt] = useState(0)
  // Bumped each time a token arrives: the LiveKitRoom key, so a rejoin
  // reconnects even if the server happened to return an identical token.
  const [roomKey, setRoomKey] = useState(0)

  const room = useMemo(() => new Room(ROOM_OPTIONS), [])

  // Connection health. 'reconnecting' = LiveKit is retrying on its own;
  // 'lost' = it gave up (or never connected) and the user must rejoin.
  const [conn, setConn] = useState<'idle' | 'connected' | 'reconnecting' | 'lost'>('idle')
  const [lostReason, setLostReason] = useState<DisconnectReason | undefined>()
  const [online, setOnline] = useState(true)

  // Camera / microphone failures (see components/session/mediaDevices.tsx).
  const deviceIssues = useDeviceIssueState()

  // Verify the actual capture each time the camera is (re)published.
  useEffect(() => {
    room.on(RoomEvent.LocalTrackPublished, logCameraCapture)
    return () => {
      room.off(RoomEvent.LocalTrackPublished, logCameraCapture)
    }
  }, [room])

  // Languages are signed into the token as participant attributes, which is
  // how the translation agent learns who speaks and reads what. They are read
  // from a ref at fetch time and are NOT effect dependencies: a new token
  // remounts the whole call. Changes mid-call are pushed to the room by the
  // backend instead (POST /api/sessions/[id]/translation).
  const langs = useRef({ sourceLang, targetLang })
  langs.current = { sourceLang, targetLang }

  useEffect(() => {
    if (!sessionId || !userName) return

    let cancelled = false
    let done = false
    let polling = false
    let isWaiting = false
    let retry: ReturnType<typeof setTimeout> | undefined
    const schedule = (ms: number) => {
      clearTimeout(retry)
      retry = setTimeout(fetchToken, ms)
    }
    const fetchToken = () => {
      // One request at a time; a tab-visible wake-up may land mid-request.
      if (cancelled || done || polling) return
      polling = true
      clearTimeout(retry)
      const params = new URLSearchParams({ room: sessionId, name: userName, role })
      if (langs.current.sourceLang) params.set('sourceLang', langs.current.sourceLang)
      if (langs.current.targetLang) params.set('targetLang', langs.current.targetLang)
      // A request that never settles (auth token refresh or the LiveKit lookup
      // hanging on a slow network) would otherwise end the polling for good and
      // strand the client in the waiting room.
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 10_000))
      Promise.race([
        apiFetch(`/api/livekit-token?${params.toString()}`).then(async r => {
          if (!r.ok) throw new TokenError(await apiErrorMessage(r, 'join the video call'))
          return r.json()
        }),
        timeout,
      ])
        .then(d => {
          if (cancelled) return
          if (d.waiting) {
            // Therapist hasn't joined yet — ask again shortly.
            isWaiting = true
            setWaiting(true)
            // A rejoin while the therapist is away goes back to waiting.
            setToken('')
            schedule(3000)
          } else if (d.token) {
            done = true
            // The therapist's plan decides whether this room may speak (TTS).
            setVoiceAllowed(d.features?.tts !== false)
            setWaiting(false)
            setToken(d.token)
            setRoomKey((k) => k + 1)
          } else setError("We couldn't join the video call. Please leave and rejoin the session.")
        })
        .catch((e) => {
          if (cancelled) return
          // While waiting, a failed poll is just retried.
          if (isWaiting) schedule(3000)
          else setError(e instanceof TokenError ? e.message : networkErrorMessage('join the video call'))
        })
        .finally(() => { polling = false })
    }
    // Browsers throttle timers in background tabs (down to once a minute), so
    // check right away when the client comes back to the tab.
    const onVisible = () => {
      if (document.visibilityState === 'visible' && isWaiting) fetchToken()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    fetchToken()
    return () => {
      cancelled = true
      clearTimeout(retry)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [sessionId, userName, role, attempt])

  // Leaving the room: pages outside a session speak as usual again.
  useEffect(() => () => setVoiceAllowed(true), [])

  const disconnect = useCallback(() => {
    room.disconnect()
  }, [room])

  // Track LiveKit's own reconnect cycle and the browser's online state.
  useEffect(() => {
    const onReconnecting = () => setConn('reconnecting')
    const onConnected = () => {
      setConn('connected')
      setLostReason(undefined)
    }
    const onDisconnected = (reason?: DisconnectReason) => {
      // Leaving on purpose (End call, unmount on rejoin), the therapist ending
      // the session or removing a guest: other parts of the page handle those.
      if (
        reason === DisconnectReason.CLIENT_INITIATED ||
        reason === DisconnectReason.ROOM_DELETED ||
        reason === DisconnectReason.PARTICIPANT_REMOVED
      ) {
        setConn('idle')
        return
      }
      setLostReason(reason)
      setConn('lost')
    }
    room
      .on(RoomEvent.Reconnecting, onReconnecting)
      .on(RoomEvent.SignalReconnecting, onReconnecting)
      .on(RoomEvent.Reconnected, onConnected)
      .on(RoomEvent.Connected, onConnected)
      .on(RoomEvent.Disconnected, onDisconnected)
    return () => {
      room
        .off(RoomEvent.Reconnecting, onReconnecting)
        .off(RoomEvent.SignalReconnecting, onReconnecting)
        .off(RoomEvent.Reconnected, onConnected)
        .off(RoomEvent.Connected, onConnected)
        .off(RoomEvent.Disconnected, onDisconnected)
    }
  }, [room])

  useEffect(() => {
    const update = () => setOnline(navigator.onLine)
    update()
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])

  // A device that publishes again is working: drop its warning.
  const { clear: clearDeviceIssue, report: reportDeviceIssue } = deviceIssues
  useEffect(() => {
    const onPublished = (pub: LocalTrackPublication) => {
      if (pub.source === Track.Source.Microphone) clearDeviceIssue('mic')
      else if (pub.source === Track.Source.Camera) clearDeviceIssue('camera')
    }
    room.on(RoomEvent.LocalTrackPublished, onPublished)
    return () => {
      room.off(RoomEvent.LocalTrackPublished, onPublished)
    }
  }, [room, clearDeviceIssue])

  // The browser refused a device (blocked permission, no device, in use by
  // another app). The call carries on without it; the notice explains the
  // fix and the mic/camera buttons keep a warning badge until it works.
  const handleMediaDeviceFailure = useCallback((failure?: MediaDeviceFailure, kind?: MediaDeviceKind) => {
    console.warn('[video] media device failure:', failure, kind)
    const f = failure ?? MediaDeviceFailure.Other
    if (kind === 'audioinput') reportDeviceIssue('mic', f)
    else if (kind === 'videoinput') reportDeviceIssue('camera', f)
    else toast("We couldn't use your camera or microphone. Check your browser's permission and try again from the call controls.", 'warning')
  }, [reportDeviceIssue])

  // LiveKitRoom reports both connect failures and failed initial publishes
  // here. Only a failure to connect leaves the room disconnected.
  const handleRoomError = useCallback((e: Error) => {
    console.warn('[video] room error:', e)
    if (room.state === ConnectionState.Disconnected) {
      setLostReason(undefined)
      setConn('lost')
    }
  }, [room])

  const retry = useCallback(() => {
    setError('')
    // Show "Reconnecting…" (not the lost panel) while a fresh token is fetched.
    setConn((c) => (c === 'lost' ? 'reconnecting' : c))
    setAttempt((a) => a + 1)
  }, [])

  const roomValue = useMemo(() => ({ disconnect, room }), [disconnect, room])

  if (error) return (
    <div role="alert" className="h-full flex flex-col items-center justify-center gap-3 px-6 text-center" style={{ minHeight: '60vh' }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: 'var(--ink)' }}>Video unavailable</div>
      <p style={{ margin: 0, maxWidth: 420, fontSize: 14, lineHeight: 1.55, color: 'var(--ink)' }}>{error}</p>
      <button
        type="button"
        onClick={retry}
        style={{ marginTop: 4, padding: '9px 20px', borderRadius: 12, border: 'none', background: 'var(--sage)', color: '#fff', fontSize: 14, fontWeight: 600, cursor: 'pointer' }}
      >
        Try again
      </button>
    </div>
  )

  if (!token && waiting && waitingScreen) return <>{waitingScreen}</>

  if (!token && waiting) return (
    <div className="h-full flex flex-col items-center justify-center gap-2" style={{ color: 'var(--ink-muted)', fontSize: 13 }}>
      <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink)' }}>Waiting for your therapist to join…</div>
      <div>You'll be connected automatically as soon as they arrive.</div>
    </div>
  )

  if (!token) return (
    <div className="h-full flex items-center justify-center" style={{ color: 'var(--ink-muted)', fontSize: 13 }}>
      Connecting video...
    </div>
  )

  return (
    <RoomCtx.Provider value={roomValue}>
      <DeviceIssuesCtx.Provider value={deviceIssues}>
        <LiveKitRoom
          key={roomKey}
          room={room}
          serverUrl={LIVEKIT_URL}
          token={token}
          connect={true}
          // Join with camera and microphone on. LiveKit applies these once, when
          // the room connects; after that the call controls turn devices on and off.
          video={devices.camera}
          audio={devices.mic}
          onMediaDeviceFailure={handleMediaDeviceFailure}
          onError={handleRoomError}
          style={{ width: '100%', height: '100%' }}
        >
          <RoomAudioRenderer />
          {children}
          <DeviceIssueNotice open={deviceIssues.noticeOpen} onClose={deviceIssues.closeNotice} />
          {conn === 'lost' ? (
            <ConnectionLostPanel reason={lostReason} online={online} onRejoin={retry} />
          ) : (conn === 'reconnecting' || (!online && conn === 'connected')) ? (
            <ReconnectingBanner offline={!online} />
          ) : null}
        </LiveKitRoom>
      </DeviceIssuesCtx.Provider>
    </RoomCtx.Provider>
  )
}

function ReconnectingBanner({ offline }: { offline: boolean }) {
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        position: 'fixed',
        top: 16,
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 96,
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '9px 16px',
        borderRadius: 999,
        background: '#2b2f33',
        color: '#fff',
        fontSize: 13.5,
        fontWeight: 600,
        boxShadow: '0 10px 28px rgba(0,0,0,0.25)',
        maxWidth: 'calc(100vw - 32px)',
      }}
    >
      <span
        aria-hidden
        className="h-3.5 w-3.5 motion-safe:animate-spin rounded-full border-2"
        style={{ borderColor: 'rgba(255,255,255,0.35)', borderTopColor: '#fff', flexShrink: 0 }}
      />
      {offline ? "You're offline. Reconnecting when your internet is back…" : 'Reconnecting…'}
    </div>
  )
}

function ConnectionLostPanel({
  reason,
  online,
  onRejoin,
}: {
  reason?: DisconnectReason
  online: boolean
  onRejoin: () => void
}) {
  const message =
    reason === DisconnectReason.DUPLICATE_IDENTITY
      ? 'You joined this session from another tab or device, so this one was disconnected.'
      : !online
        ? "You're offline. Check your internet connection, then rejoin."
        : 'Your connection to the video call dropped and could not be restored.'
  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 105,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        background: 'rgba(10,16,14,0.55)',
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="conn-lost-title"
        aria-describedby="conn-lost-desc"
        style={{
          width: 'min(380px, 100%)',
          padding: '22px 24px',
          borderRadius: 18,
          background: '#fff',
          color: '#2b2f33',
          textAlign: 'center',
          boxShadow: '0 18px 44px rgba(0,0,0,0.3)',
        }}
      >
        <h2 id="conn-lost-title" style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>Connection lost</h2>
        <p id="conn-lost-desc" style={{ margin: '8px 0 18px', fontSize: 14, lineHeight: 1.55, color: '#4a5056' }}>
          {message}
        </p>
        <button
          type="button"
          autoFocus
          onClick={onRejoin}
          style={{ width: '100%', padding: '11px 16px', borderRadius: 12, border: 'none', background: '#237a49', color: '#fff', fontSize: 14.5, fontWeight: 600, cursor: 'pointer' }}
        >
          Rejoin
        </button>
      </div>
    </div>
  )
}
