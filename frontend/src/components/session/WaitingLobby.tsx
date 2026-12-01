'use client'

// Client waiting lobby: shown while the guest waits for the therapist to let
// them in (<GuestAdmissionGate>), and by <StaadVideo> while the backend
// withholds the video token. Styled with the website's STAAD design system
// (.staad-ui tokens), so it follows the site's light/dark theme.
//
// The camera preview lets the client check how they look before the call. It
// starts on its own (everyone joins with the camera on) and can be turned off
// with the camera button. A microphone level meter shows the mic is picking
// them up. Both streams are stopped on unmount so LiveKit can take the devices
// when they join.

import { useEffect, useRef, useState } from 'react'
import { Camera, CameraOff, Mic, MicOff } from 'lucide-react'
import { useDeviceChoice } from './DeviceConsent'
import { deviceIssueHelp, deviceIssueShort, failureFromError } from './mediaDevices'
import type { MediaDeviceFailure } from 'livekit-client'
import CrisisHelpline from '@/components/CrisisHelpline'

/**
 * Live input level (0–1) of the default microphone, via a Web Audio
 * AnalyserNode. Stops the mic and closes the audio context on unmount.
 */
function useMicLevel(enabled: boolean) {
  const [level, setLevel] = useState(0)
  const [failure, setFailure] = useState<MediaDeviceFailure | null>(null)
  useEffect(() => {
    if (!enabled || !navigator.mediaDevices?.getUserMedia) return
    let cancelled = false
    let stream: MediaStream | null = null
    let ctx: AudioContext | null = null
    let raf = 0
    let last = 0
    navigator.mediaDevices
      .getUserMedia({ audio: true, video: false })
      .then((s) => {
        if (cancelled) return s.getTracks().forEach((t) => t.stop())
        stream = s
        setFailure(null)
        const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
        ctx = new AC()
        const analyser = ctx.createAnalyser()
        analyser.fftSize = 512
        ctx.createMediaStreamSource(s).connect(analyser)
        const buf = new Uint8Array(analyser.fftSize)
        const tick = (t: number) => {
          raf = requestAnimationFrame(tick)
          // ~12 updates a second is plenty for a meter (and for screen readers).
          if (t - last < 80) return
          last = t
          analyser.getByteTimeDomainData(buf)
          let sum = 0
          for (let i = 0; i < buf.length; i++) {
            const v = (buf[i] - 128) / 128
            sum += v * v
          }
          const rms = Math.sqrt(sum / buf.length)
          setLevel(Math.min(1, rms * 4))
        }
        raf = requestAnimationFrame(tick)
      })
      .catch((e) => {
        if (!cancelled) setFailure(failureFromError(e))
      })
    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      stream?.getTracks().forEach((t) => t.stop())
      ctx?.close().catch(() => {})
      setLevel(0)
    }
  }, [enabled])
  return { level, failure }
}

const TIPS = [
  'Find a quiet, private place for your session.',
  'Headphones help the therapist hear you clearly.',
  'Keep your face well lit and in view of the camera.',
]

export default function WaitingLobby({
  therapistName,
  selfName,
  title,
  message,
}: {
  therapistName?: string
  selfName?: string
  /** Override the default "Waiting for … to join" copy (e.g. the admission waiting room). */
  title?: string
  message?: string
}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const { choice } = useDeviceChoice()
  const [cameraOn, setCameraOn] = useState(() => choice?.camera === true)
  const [cameraError, setCameraError] = useState<MediaDeviceFailure | null>(null)
  const mic = useMicLevel(choice?.mic !== false)
  const [waited, setWaited] = useState(0)

  useEffect(() => {
    const t = setInterval(() => setWaited((s) => s + 1), 1000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    const stop = () => {
      streamRef.current?.getTracks().forEach((t) => t.stop())
      streamRef.current = null
    }
    if (!cameraOn) {
      stop()
      return
    }
    let cancelled = false
    navigator.mediaDevices
      ?.getUserMedia({ video: true, audio: false })
      .then((stream) => {
        if (cancelled) return stream.getTracks().forEach((t) => t.stop())
        streamRef.current = stream
        setCameraError(null)
        if (videoRef.current) videoRef.current.srcObject = stream
      })
      .catch((e) => {
        if (cancelled) return
        // Explained inline in the preview (blocked / missing / in use).
        setCameraError(failureFromError(e))
      })
    return () => {
      cancelled = true
      stop()
    }
  }, [cameraOn])

  const mm = String(Math.floor(waited / 60)).padStart(2, '0')
  const ss = String(waited % 60).padStart(2, '0')
  const who = therapistName && therapistName !== 'Therapist' ? therapistName : 'your therapist'

  return (
    <main
      className="staad-ui"
      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '40px 16px', overflowY: 'auto' }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 920,
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
          gap: 20,
          alignItems: 'center',
        }}
      >
        {/* Self preview */}
        <div
          style={{
            position: 'relative',
            width: '100%',
            // Grid items default to min-width:auto, and the <video>'s intrinsic
            // width would then push this column into the status card.
            minWidth: 0,
            aspectRatio: '4 / 3',
            borderRadius: 32,
            overflow: 'hidden',
            background: 'var(--panel)',
            border: '1px solid var(--line)',
          }}
        >
          {cameraOn && !cameraError ? (
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              style={{ width: '100%', height: '100%', objectFit: 'cover', transform: 'scaleX(-1)' }}
            />
          ) : (
            <div
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 10,
                padding: 20,
                textAlign: 'center',
                color: 'rgba(255,255,255,0.85)',
                fontSize: 13,
              }}
            >
              <CameraOff size={28} aria-hidden />
              {cameraError ? (
                <span role="alert" style={{ maxWidth: 320, lineHeight: 1.5 }}>
                  <strong style={{ display: 'block', color: '#fff', marginBottom: 4 }}>{deviceIssueShort('camera', cameraError)}</strong>
                  {deviceIssueHelp('camera', cameraError)} You can still join with audio.
                </span>
              ) : (
                'Camera is off. Press the camera button to preview it.'
              )}
            </div>
          )}
          {selfName && (
            <span className="badge" style={{ position: 'absolute', left: 14, bottom: 14, background: 'var(--surface-2)', color: 'var(--ink)', fontWeight: 600 }}>
              {selfName} (you)
            </span>
          )}
          <button
            type="button"
            onClick={() => setCameraOn((v) => !v)}
            title={cameraOn ? 'Turn camera preview off' : 'Preview your camera'}
            aria-label={cameraOn ? 'Turn camera preview off' : 'Preview your camera'}
            style={{
              position: 'absolute',
              right: 14,
              bottom: 14,
              width: 42,
              height: 42,
              borderRadius: '50%',
              border: 'none',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              background: cameraOn ? 'var(--surface-2)' : 'var(--red)',
              color: cameraOn ? 'var(--ink)' : '#fff',
            }}
          >
            {cameraOn ? <Camera size={18} /> : <CameraOff size={18} />}
          </button>
        </div>

        {/* Status */}
        <section className="card" style={{ transform: 'none', padding: 32, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
            <span style={{ position: 'relative', width: 10, height: 10 }}>
              <span className="lobby-ping" style={{ position: 'absolute', inset: 0, borderRadius: '50%', background: 'var(--ok)', animation: 'lobbyPing 1.6s ease-out infinite' }} />
              <span style={{ position: 'absolute', inset: 0, borderRadius: '50%', background: 'var(--ok)' }} />
            </span>
            <span className="eyebrow">Waiting room</span>
          </div>

          <h1
            style={{
              margin: 0,
              fontFamily: 'var(--font-display)',
              fontSize: 26,
              lineHeight: 1.25,
              fontWeight: 500,
              letterSpacing: '-0.4px',
              color: 'var(--ink)',
            }}
          >
            {title ?? `Waiting for ${who} to join`}
          </h1>
          <p style={{ margin: '10px 0 0', fontSize: 14, lineHeight: 1.6, color: 'var(--muted)' }}>
            {message ?? "You'll be connected automatically as soon as they arrive. Please keep this page open."}
          </p>

          <div>
            <span className="badge badge--neutral" style={{ marginTop: 20, fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>
              Waiting {mm}:{ss}
            </span>
          </div>

          <ul style={{ margin: '24px 0 0', padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 10 }}>
            {TIPS.map((tip) => (
              <li key={tip} style={{ display: 'flex', gap: 10, fontSize: 13.5, lineHeight: 1.5, color: 'var(--ink)' }}>
                <span style={{ marginTop: 6, width: 6, height: 6, flexShrink: 0, borderRadius: '50%', background: 'var(--ok)' }} />
                {tip}
              </li>
            ))}
          </ul>

          <div style={{ marginTop: 22 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ display: 'flex', color: mic.failure ? 'var(--red)' : 'var(--ink)' }} aria-hidden>
                {mic.failure ? <MicOff size={18} /> : <Mic size={18} />}
              </span>
              <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--ink)' }} id="lobby-mic-label">
                Microphone
              </span>
              <div
                role="meter"
                aria-labelledby="lobby-mic-label"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(mic.level * 100)}
                style={{ flex: 1, height: 8, borderRadius: 999, background: 'var(--line)', overflow: 'hidden' }}
              >
                <div
                  style={{
                    width: `${Math.round(mic.level * 100)}%`,
                    height: '100%',
                    borderRadius: 999,
                    background: 'var(--meter, var(--ok))',
                    transition: 'width 80ms linear',
                  }}
                />
              </div>
            </div>
            <p role={mic.failure ? 'alert' : undefined} style={{ margin: '6px 0 0', fontSize: 12.5, lineHeight: 1.5, color: 'var(--muted)' }}>
              {mic.failure
                ? `${deviceIssueShort('mic', mic.failure)}. ${deviceIssueHelp('mic', mic.failure)}`
                : 'Say something: the bar should move when you speak.'}
            </p>
          </div>

          <CrisisHelpline compact style={{ marginTop: 22, color: 'var(--ink)' }} />
        </section>
      </div>

      <style>{`
        @keyframes lobbyPing {
          0% { transform: scale(1); opacity: 0.6; }
          100% { transform: scale(2.6); opacity: 0; }
        }
        @media (prefers-reduced-motion: reduce) {
          .lobby-ping { animation: none !important; opacity: 0 !important; }
        }
      `}</style>
    </main>
  )
}
