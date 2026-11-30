'use client'

// "Before you join": the participant decides whether STAAD may use their
// camera and microphone for this session BEFORE anything touches a device.
// Nothing in the session flow calls getUserMedia or publishes a LiveKit track
// until a choice exists here:
//   - <StaadVideo> shows this screen instead of connecting the room, then
//     connects with exactly the devices chosen (video/audio props).
//   - <GuestAdmissionGate> shows it before the waiting room.
//   - <WaitingLobby> only starts its camera preview if the camera was chosen
//     (or the person presses the preview button themselves).
// The browser's own permission prompt therefore appears only after a click.
// The choice is remembered for this session in this tab only (sessionStorage),
// so a reload doesn't ask again; devices can be turned on or off later from
// the call controls either way.

import { createContext, useCallback, useContext, useMemo, useState } from 'react'
import { Camera, ChevronRight, Lock, Mic, Radio, Video, VideoOff } from 'lucide-react'

interface DeviceChoice {
  camera: boolean
  mic: boolean
}

interface DeviceConsentValue {
  choice: DeviceChoice | null
  choose: (choice: DeviceChoice) => void
}

const Ctx = createContext<DeviceConsentValue>({ choice: null, choose: () => {} })

const storageKey = (sessionId: string) => `staad.devices.${sessionId}`

function readStored(sessionId: string): DeviceChoice | null {
  try {
    const raw = sessionStorage.getItem(storageKey(sessionId))
    if (!raw) return null
    const v = JSON.parse(raw)
    if (typeof v?.camera === 'boolean' && typeof v?.mic === 'boolean') return { camera: v.camera, mic: v.mic }
  } catch {
    // Storage blocked or corrupt: ask again.
  }
  return null
}

export function DeviceConsentProvider({ sessionId, children }: { sessionId: string; children: React.ReactNode }) {
  const [choice, setChoice] = useState<DeviceChoice | null>(() =>
    typeof window === 'undefined' ? null : readStored(sessionId))

  const choose = useCallback(
    (next: DeviceChoice) => {
      setChoice(next)
      try {
        sessionStorage.setItem(storageKey(sessionId), JSON.stringify(next))
      } catch {
        // Not remembered across reloads; the call still works.
      }
    },
    [sessionId]
  )

  const value = useMemo(() => ({ choice, choose }), [choice, choose])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

/** The participant's device choice for this session, or null before they choose. */
export function useDeviceChoice() {
  return useContext(Ctx)
}

const OPTIONS: { label: string; hint: string; choice: DeviceChoice; icon: React.ReactNode; recommended?: boolean }[] = [
  {
    label: 'Camera and microphone',
    hint: 'They can see and hear you.',
    choice: { camera: true, mic: true },
    icon: <Camera size={20} aria-hidden />,
    recommended: true,
  },
  {
    label: 'Microphone only',
    hint: 'They can hear you, but not see you.',
    choice: { camera: false, mic: true },
    icon: <Mic size={20} aria-hidden />,
  },
  {
    label: 'No camera or microphone',
    hint: 'You can still see and hear them.',
    choice: { camera: false, mic: false },
    icon: <VideoOff size={20} aria-hidden />,
  },
]

// Fallback labels the session page uses before the other person has joined;
// they aren't names, so the copy leaves the name out instead.
const PLACEHOLDER_NAMES = new Set(['', 'therapist', 'participant', 'client', 'guest'])

export function DeviceConsentScreen({ peerName }: { peerName?: string }) {
  const { choose } = useDeviceChoice()
  const name = peerName?.trim() ?? ''
  const who = PLACEHOLDER_NAMES.has(name.toLowerCase()) ? null : name

  return (
    // Fixed to the viewport: the screen is shown inside containers of varying
    // height (the call area, the guest gate), and must never leave a band of
    // the page showing beneath it. Styles: .dc-* in staad-extras.css.
    <main className="staad-ui dc-screen">
      <section className="dc-card" aria-labelledby="device-consent-title">
        <div className="dc-head">
          <span className="dc-mark" aria-hidden>
            <Video size={22} />
          </span>
          <span className="eyebrow">Before you join</span>
        </div>

        <h1 id="device-consent-title" className="dc-title">
          How would you like to join?
        </h1>
        <p className="dc-lead">
          Choose what STAAD may use for this live session{who ? <> with <strong>{who}</strong></> : null}. Your browser
          asks for permission after you choose.
        </p>

        <ul className="dc-facts" aria-label="About your video and audio">
          <li>
            <Lock size={14} aria-hidden /> Not recorded
          </li>
          <li>
            <Radio size={14} aria-hidden /> Live only, to {who ?? 'the other participant'}
          </li>
        </ul>

        <div role="group" aria-label="How do you want to join?" className="dc-options">
          {OPTIONS.map((o) => (
            <button
              key={o.label}
              type="button"
              onClick={() => choose(o.choice)}
              className={`dc-opt${o.recommended ? ' dc-opt--primary' : ''}`}
            >
              <span className="dc-opt__ic">{o.icon}</span>
              <span className="dc-opt__txt">
                <span className="dc-opt__label">
                  {o.label}
                  {o.recommended && <span className="dc-opt__badge">Recommended</span>}
                </span>
                <span className="dc-opt__hint">{o.hint}</span>
              </span>
              <ChevronRight size={18} className="dc-opt__go" aria-hidden />
            </button>
          ))}
        </div>

        <p className="dc-note">
          You can turn your camera and microphone on or off at any time from the call controls. AI features such as
          captions are a separate choice, asked in the call.{' '}
          <a href="/privacy" target="_blank" rel="noopener">
            Privacy Policy
          </a>
        </p>
      </section>
    </main>
  )
}
