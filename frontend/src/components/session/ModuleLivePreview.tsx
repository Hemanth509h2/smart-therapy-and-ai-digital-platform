'use client'

// A small live preview of a module inside the in-session module picker
// (TherapyModulesPanel). It runs in the therapist's private preview room
// (POST /api/modules/preview, the same room "Open module" uses), never in the
// session's own room, under its own LiveKit Room that is never connected, and
// with the session's call hidden (DetachedFromSessionRoom): nothing done in the
// preview reaches the client. A module that crashes here only loses its
// preview (PreviewBoundary), never the call around it.
import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { DetachedFromSessionRoom } from '@/components/StaadVideo'
import { RoomContext } from '@livekit/components-react'
import { Room } from 'livekit-client'
import { ModuleContent, SkillModuleView } from '@/components/GlassModulePanel'
import { apiFetch } from '@/lib/api'
import { apiErrorMessage, caughtErrorMessage } from '@/lib/apiError'
import { isSkillModule } from '@/lib/modules'
import { RC } from './roomTheme'
import { ModuleHeaderSlot } from './moduleHeaderSlot'
import { ModulePreviewContext } from './modulePreviewContext'

// The module is laid out at this size, then scaled down to fit the pane.
const STAGE_W = 960
const STAGE_H = 600

// One preview room per page load: the backend rate-limits provisioning.
let roomPromise: Promise<string> | null = null
function previewRoomId(): Promise<string> {
  roomPromise ??= apiFetch('/api/modules/preview', { method: 'POST' })
    .then(async (res) => {
      if (!res.ok) throw new Error(await apiErrorMessage(res, 'load the preview'))
      return ((await res.json()) as { sessionId: string }).sessionId
    })
    .catch((e) => {
      roomPromise = null // let the next attempt try again
      throw e
    })
  return roomPromise
}

export default function ModuleLivePreview({ moduleId, interactive = true }: {
  moduleId: string
  /** False while only hovering a tile: the preview plays but can't be clicked. */
  interactive?: boolean
}) {
  const room = useMemo(() => new Room(), [])
  useEffect(() => () => void room.disconnect(), [room])
  const [roomId, setRoomId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(0.3)

  useEffect(() => {
    let cancelled = false
    previewRoomId()
      .then((id) => !cancelled && setRoomId(id))
      .catch((e) => !cancelled && setError(caughtErrorMessage(e, 'load the preview')))
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const fit = () => setScale(el.clientWidth / STAGE_W)
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const dark = isSkillModule(moduleId)
  return (
    <div
      ref={boxRef}
      style={{
        position: 'relative', width: '100%', aspectRatio: `${STAGE_W} / ${STAGE_H}`, overflow: 'hidden',
        borderRadius: 12, border: `1px solid ${RC.border}`, background: dark ? '#101b18' : RC.pageBg,
      }}
    >
      {error ? (
        <p style={{ margin: 0, padding: 12, fontSize: 12, color: RC.inkMuted }}>{error}</p>
      ) : !roomId ? (
        <p style={{ margin: 0, padding: 12, fontSize: 12, color: RC.inkMuted }}>Loading preview…</p>
      ) : (
        <PreviewBoundary>
        <DetachedFromSessionRoom>
        <RoomContext.Provider value={room}>
        {/* Keep header controls inside the preview, not in a live stage's header. */}
        <ModuleHeaderSlot.Provider value={null}>
        <ModulePreviewContext.Provider value={true}>
          <div
            style={{
              pointerEvents: interactive ? undefined : 'none',
              position: 'absolute', left: 0, top: 0, width: STAGE_W, height: STAGE_H,
              transform: `scale(${scale})`, transformOrigin: 'top left', display: 'flex', justifyContent: 'center',
            }}
          >
            {dark ? (
              <SkillModuleView moduleId={moduleId} sessionId={roomId} role="therapist" isLocked={false} />
            ) : (
              <ModuleContent activeModule={moduleId} sessionId={roomId} role="therapist" isLocked={false} isTherapist />
            )}
          </div>
        </ModulePreviewContext.Provider>
        </ModuleHeaderSlot.Provider>
        </RoomContext.Provider>
        </DetachedFromSessionRoom>
        </PreviewBoundary>
      )}
    </div>
  )
}

class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(error: unknown) {
    console.warn('[module preview] failed', error)
  }
  render() {
    if (this.state.failed) {
      return <p style={{ margin: 0, padding: 12, fontSize: 12, color: RC.inkMuted }}>Preview unavailable for this module. You can still start it.</p>
    }
    return this.props.children
  }
}
