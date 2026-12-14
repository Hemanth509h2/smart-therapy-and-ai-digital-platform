'use client'

// Camera / microphone problems in the call, and the device picker.
//
// <StaadVideo> owns the state: LiveKit reports every failed getUserMedia as
// RoomEvent.MediaDevicesError (initial publish AND later toggles), which
// StaadVideo maps to a per-device issue and clears again once that device
// publishes. Everything here reads that state through DeviceIssuesCtx:
//   - useDeviceToggles(): mute/camera toggles that never throw unhandled.
//   - <DeviceWarnBadge>: the persistent "!" on a failed device's button.
//   - <DeviceIssueNotice>: what went wrong and how to fix it, by error type.
//   - <DeviceSettingsDialog>: mic / camera / speaker selection.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useLocalParticipant, useMediaDeviceSelect } from '@livekit/components-react'
import { MediaDeviceFailure, supportsAudioOutputSelection } from 'livekit-client'
import { AlertTriangle, X } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'

export type DeviceKind = 'mic' | 'camera'
export type DeviceIssues = Partial<Record<DeviceKind, MediaDeviceFailure>>

interface DeviceIssuesValue {
  issues: DeviceIssues
  report: (kind: DeviceKind, failure: MediaDeviceFailure) => void
  /** Re-open the notice (e.g. the user clicks a device button with a warning). */
  showNotice: () => void
}

export const DeviceIssuesCtx = createContext<DeviceIssuesValue>({
  issues: {},
  report: () => {},
  showNotice: () => {},
})

export const useDeviceIssues = () => useContext(DeviceIssuesCtx)

const NOUN: Record<DeviceKind, string> = { mic: 'microphone', camera: 'camera' }

export function failureFromError(e: unknown): MediaDeviceFailure {
  return MediaDeviceFailure.getFailure(e) ?? MediaDeviceFailure.Other
}

/** Short label for a button tooltip / aria-label. */
export function deviceIssueShort(kind: DeviceKind, f: MediaDeviceFailure): string {
  switch (f) {
    case MediaDeviceFailure.PermissionDenied:
      return `${cap(NOUN[kind])} blocked by the browser`
    case MediaDeviceFailure.NotFound:
      return `No ${NOUN[kind]} found`
    case MediaDeviceFailure.DeviceInUse:
      return `${cap(NOUN[kind])} in use by another app`
    default:
      return `${cap(NOUN[kind])} not working`
  }
}

/** Full explanation with the fix, by error type. */
export function deviceIssueHelp(kind: DeviceKind, f: MediaDeviceFailure): string {
  const noun = NOUN[kind]
  switch (f) {
    case MediaDeviceFailure.PermissionDenied:
      return `Your browser is blocking the ${noun}. Click the lock or settings icon at the left of the address bar, set ${cap(noun)} to “Allow”, then reload this page.`
    case MediaDeviceFailure.NotFound:
      return `We couldn't find a ${noun}. Plug one in or switch it on, then try again.`
    case MediaDeviceFailure.DeviceInUse:
      return `Your ${noun} is being used by another app (for example Zoom, Teams or another browser tab). Close that app, then try again.`
    default:
      return `We couldn't start your ${noun}. Try again, or reload the page.`
  }
}

function cap(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/**
 * Mic / camera toggles. A failure (blocked permission, no device, device in
 * use) is routed into the shared issue state instead of an unhandled promise
 * rejection; LiveKit's MediaDevicesError event usually reports it too, which
 * is harmless (report is idempotent).
 */
export function useDeviceToggles() {
  const { localParticipant, isMicrophoneEnabled, isCameraEnabled } = useLocalParticipant()
  const { issues, report, showNotice } = useDeviceIssues()

  const toggleMic = useCallback(() => {
    if (!localParticipant) return
    if (issues.mic) showNotice()
    localParticipant.setMicrophoneEnabled(!isMicrophoneEnabled).catch((e) => report('mic', failureFromError(e)))
  }, [localParticipant, isMicrophoneEnabled, issues.mic, report, showNotice])

  const toggleCamera = useCallback(() => {
    if (!localParticipant) return
    if (issues.camera) showNotice()
    localParticipant.setCameraEnabled(!isCameraEnabled).catch((e) => report('camera', failureFromError(e)))
  }, [localParticipant, isCameraEnabled, issues.camera, report, showNotice])

  return {
    isMicrophoneEnabled,
    isCameraEnabled,
    toggleMic,
    toggleCamera,
    micIssue: issues.mic,
    cameraIssue: issues.camera,
  }
}

/** Small persistent warning dot for a device button whose device failed. */
export function DeviceWarnBadge({ size = 16 }: { size?: number }) {
  return (
    <span
      aria-hidden
      style={{
        position: 'absolute',
        top: -3,
        right: -3,
        width: size,
        height: size,
        borderRadius: '50%',
        background: '#b45309',
        color: '#fff',
        border: '2px solid #fff',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: size - 6,
        fontWeight: 800,
        lineHeight: 1,
        pointerEvents: 'none',
      }}
    >
      !
    </span>
  )
}

/**
 * Explains each failed device and offers the fix. Rendered by StaadVideo inside
 * the room; dismissible (the button badges stay until the device works).
 */
export function DeviceIssueNotice({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { issues, report } = useDeviceIssues()
  const { localParticipant } = useLocalParticipant()
  const kinds = (Object.keys(issues) as DeviceKind[]).filter((k) => issues[k])
  const [retrying, setRetrying] = useState(false)
  if (!open || kinds.length === 0) return null

  const blocked = kinds.some((k) => issues[k] === MediaDeviceFailure.PermissionDenied)

  const retry = async () => {
    if (!localParticipant) return
    setRetrying(true)
    await Promise.all(
      kinds.map((k) =>
        (k === 'mic' ? localParticipant.setMicrophoneEnabled(true) : localParticipant.setCameraEnabled(true)).catch((e) =>
          report(k, failureFromError(e))
        )
      )
    )
    setRetrying(false)
  }

  const btn: React.CSSProperties = {
    padding: '7px 14px',
    borderRadius: 10,
    fontSize: 13,
    fontWeight: 600,
    cursor: 'pointer',
    border: '1px solid #d6dae0',
    background: '#fff',
    color: '#2b2f33',
  }

  return (
    <div
      role="alert"
      style={{
        position: 'fixed',
        top: 76,
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 95,
        width: 'min(440px, calc(100vw - 32px))',
        padding: '14px 16px',
        borderRadius: 16,
        background: '#fffbeb',
        border: '1px solid #f3d38b',
        color: '#2b2f33',
        boxShadow: '0 12px 32px rgba(0,0,0,0.18)',
        fontSize: 13.5,
        lineHeight: 1.5,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        <AlertTriangle size={18} color="#b45309" style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
        <div style={{ flex: 1, minWidth: 0 }}>
          {kinds.map((k) => (
            <p key={k} style={{ margin: '0 0 6px' }}>
              <strong style={{ fontWeight: 700 }}>{deviceIssueShort(k, issues[k]!)}.</strong> {deviceIssueHelp(k, issues[k]!)}
            </p>
          ))}
          <p style={{ margin: '0 0 10px', fontSize: 12.5, color: '#5b4a1f' }}>The call carries on without it.</p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {blocked && (
              <button type="button" style={{ ...btn, background: '#237a49', color: '#fff', border: 'none' }} onClick={() => window.location.reload()}>
                Reload page
              </button>
            )}
            <button type="button" style={btn} onClick={retry} disabled={retrying}>
              {retrying ? 'Trying…' : 'Try again'}
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Dismiss device warning"
          style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#5b4a1f', padding: 2, display: 'flex' }}
        >
          <X size={16} />
        </button>
      </div>
    </div>
  )
}

function DeviceSelect({ kind, label }: { kind: MediaDeviceKind; label: string }) {
  const [error, setError] = useState('')
  const { devices, activeDeviceId, setActiveMediaDevice } = useMediaDeviceSelect({
    kind,
    requestPermissions: false,
    onError: () => setError(`Couldn't switch the ${label.toLowerCase()}.`),
  })
  const id = `device-${kind}`
  const named = devices.filter((d) => d.deviceId)
  return (
    <div className="field" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <label htmlFor={id} style={{ fontWeight: 600, fontSize: 13.5 }}>
        {label}
      </label>
      {named.length === 0 ? (
        <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)' }}>
          No {label.toLowerCase()} found, or the browser hasn&apos;t been allowed to use it yet.
        </p>
      ) : (
        <select
          id={id}
          value={activeDeviceId || named[0].deviceId}
          aria-describedby={error ? `${id}-err` : undefined}
          onChange={(e) => {
            setError('')
            setActiveMediaDevice(e.target.value).catch(() => setError(`Couldn't switch the ${label.toLowerCase()}.`))
          }}
        >
          {named.map((d, i) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || `${label} ${i + 1}`}
            </option>
          ))}
        </select>
      )}
      {error && (
        <p id={`${id}-err`} role="alert" style={{ margin: 0, fontSize: 12.5, color: 'var(--red)' }}>
          {error}
        </p>
      )}
    </div>
  )
}

/** Microphone / camera / speaker picker. Must render inside the LiveKit room. */
export function DeviceSettingsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const canPickSpeaker = useRef(typeof window !== 'undefined' && supportsAudioOutputSelection()).current
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent overlayClassName="z-[120]" className="staad-ui ds-dialog z-[120] gap-0 p-0 sm:max-w-md">
        <div className="px-6 pb-3 pt-6 pr-12">
          <DialogTitle className="ds-title text-[22px] leading-tight">Audio &amp; video settings</DialogTitle>
          <DialogDescription className="mt-1.5 text-[13.5px] leading-relaxed" style={{ color: 'var(--ds-muted, var(--muted))' }}>
            Choose which devices to use in this call.
          </DialogDescription>
        </div>
        {/* Only mounted while open, so the device lists are fresh each time. */}
        {open && (
          <div className="space-y-4 px-6 pb-6" style={{ color: 'var(--ink)' }}>
            <DeviceSelect kind="audioinput" label="Microphone" />
            <DeviceSelect kind="videoinput" label="Camera" />
            {canPickSpeaker && <DeviceSelect kind="audiooutput" label="Speaker" />}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** State for a component that opens the device notice on new failures. */
export function useDeviceIssueState() {
  const [issues, setIssues] = useState<DeviceIssues>({})
  const [noticeOpen, setNoticeOpen] = useState(false)
  const report = useCallback((kind: DeviceKind, failure: MediaDeviceFailure) => {
    setIssues((prev) => (prev[kind] === failure ? prev : { ...prev, [kind]: failure }))
    setNoticeOpen(true)
  }, [])
  const clear = useCallback((kind: DeviceKind) => {
    setIssues((prev) => {
      if (!prev[kind]) return prev
      const next = { ...prev }
      delete next[kind]
      return next
    })
  }, [])
  const showNotice = useCallback(() => setNoticeOpen(true), [])
  // Nothing left to explain: close the notice.
  useEffect(() => {
    if (!issues.mic && !issues.camera) setNoticeOpen(false)
  }, [issues])
  const closeNotice = useCallback(() => setNoticeOpen(false), [])
  return useMemo(
    () => ({ issues, report, clear, showNotice, noticeOpen, closeNotice }),
    [issues, report, clear, showNotice, noticeOpen, closeNotice]
  )
}
