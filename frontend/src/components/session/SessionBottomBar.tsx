'use client'
import {
  Mic, MicOff, Camera, CameraOff, PhoneOff, ChevronUp,
  MonitorUp, NotebookPen, PenTool, Blocks, Settings,
  Smile, Lock, LockOpen, Sparkles, Video, Captions,
} from 'lucide-react'
import { RC } from './roomTheme'
import type { SidebarPanel } from './sessionPanels'
import { DeviceWarnBadge, deviceIssueShort, useDeviceToggles } from './mediaDevices'

// Therapist bottom bar.
//   [End Call] [Mic ▾] [Camera ▾]   ···   [Screen Share] [AI Assistant] [AI Notes]
//   [Whiteboard] [Therapy Modules] [Reactions] [Control] [Settings]
//
// Mic/camera use the shared LiveKit toggles (failures show a warning badge and
// the device notice); device switching lives behind Settings. Screen share is a
// UI toggle placeholder — no screen-share implementation exists in the codebase
// to reuse. Reactions and Control (therapist lock) are carried over from the
// previous toolbar so no existing feature is lost.
export default function SessionBottomBar({
  activePanel,
  onSelectPanel,
  modulesOpen,
  onToggleModules,
  onEndCall,
  reactionBarOpen,
  onToggleReactions,
  isLocked,
  onToggleLock,
  screenSharing,
  onToggleScreenShare,
  showBackToVideo,
  onBackToVideo,
  captionsOpen = false,
  onToggleCaptions,
  onOpenSettings,
}: {
  activePanel: SidebarPanel
  onSelectPanel: (panel: Exclude<SidebarPanel, null>) => void
  modulesOpen: boolean
  onToggleModules: () => void
  onEndCall: () => void
  reactionBarOpen: boolean
  onToggleReactions: () => void
  isLocked: boolean
  onToggleLock: () => void
  screenSharing: boolean
  onToggleScreenShare: () => void
  showBackToVideo?: boolean
  onBackToVideo?: () => void
  captionsOpen?: boolean
  onToggleCaptions?: () => void
  /** Opens the microphone / camera / speaker picker. */
  onOpenSettings?: () => void
}) {
  const { isMicrophoneEnabled, isCameraEnabled, toggleMic, toggleCamera, micIssue, cameraIssue } = useDeviceToggles()

  const circle = (opts?: { danger?: boolean; off?: boolean }): React.CSSProperties => ({
    width: 44,
    height: 44,
    borderRadius: '50%',
    border: 'none',
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    background: opts?.danger ? RC.red : opts?.off ? RC.redSoft : RC.tile,
    color: opts?.danger ? '#fff' : opts?.off ? RC.red : RC.ink,
    transition: 'all 0.15s',
  })

  // Active = the panel this button controls is the one currently open.
  const item = (active: boolean): React.CSSProperties => ({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 3,
    minWidth: 62,
    padding: '7px 8px',
    borderRadius: 14,
    border: `1px solid ${active ? RC.green : RC.border}`,
    background: active ? RC.tileActive : RC.tile,
    color: active ? RC.greenDark : RC.ink,
    fontSize: 13.5,
    fontWeight: 600,
    cursor: 'pointer',
    position: 'relative',
    transition: 'all 0.15s',
    whiteSpace: 'nowrap',
  })

  const chevron = (
    <ChevronUp
      size={10}
      style={{ position: 'absolute', bottom: 2, right: 4, color: RC.inkMuted, pointerEvents: 'none' }}
    />
  )

  return (
    <div
      style={{
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '9px 12px',
        borderRadius: 18,
        background: RC.panel,
        border: `1px solid ${RC.border}`,
        boxShadow: '0 6px 18px rgba(20,30,40,0.05)',
        overflowX: 'auto',
      }}
    >
      {/* ---- LEFT: end call / mic / camera ---- */}
      {/* Labelled, not just an icon: ending the session also expires the
          patient's join link, so it should be unmistakable. */}
      <button
        title="End the session for everyone. The patient's link stops working."
        onClick={onEndCall}
        style={{
          ...circle({ danger: true }),
          width: 'auto',
          borderRadius: 22,
          padding: '0 16px',
          gap: 7,
          fontSize: 13.5,
          fontWeight: 600,
          whiteSpace: 'nowrap',
        }}
      >
        <PhoneOff size={18} />
        End session
      </button>

      <div style={{ position: 'relative', flexShrink: 0 }}>
        <button
          title={micIssue ? deviceIssueShort('mic', micIssue) : isMicrophoneEnabled ? 'Mute' : 'Unmute'}
          aria-label={`${isMicrophoneEnabled ? 'Mute' : 'Unmute'}${micIssue ? ` (${deviceIssueShort('mic', micIssue)})` : ''}`}
          aria-pressed={!isMicrophoneEnabled}
          onClick={toggleMic}
          style={circle({ off: !isMicrophoneEnabled })}
        >
          {isMicrophoneEnabled ? <Mic size={18} /> : <MicOff size={18} />}
        </button>
        {micIssue && <DeviceWarnBadge />}
        {chevron}
      </div>

      <div style={{ position: 'relative', flexShrink: 0 }}>
        <button
          title={cameraIssue ? deviceIssueShort('camera', cameraIssue) : isCameraEnabled ? 'Stop camera' : 'Start camera'}
          aria-label={`${isCameraEnabled ? 'Stop camera' : 'Start camera'}${cameraIssue ? ` (${deviceIssueShort('camera', cameraIssue)})` : ''}`}
          aria-pressed={!isCameraEnabled}
          onClick={toggleCamera}
          style={circle({ off: !isCameraEnabled })}
        >
          {isCameraEnabled ? <Camera size={18} /> : <CameraOff size={18} />}
        </button>
        {cameraIssue && <DeviceWarnBadge />}
        {chevron}
      </div>

      <div style={{ width: 1, height: 30, background: RC.border, flexShrink: 0 }} />

      {/* ---- CENTRE/RIGHT: panel toggles + utilities ---- */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, justifyContent: 'center' }}>
        <button
          onClick={onToggleScreenShare}
          title="Screen share (placeholder)"
          style={item(screenSharing)}
        >
          <MonitorUp size={17} /> Share
        </button>

        {showBackToVideo && (
          <button onClick={onBackToVideo} title="Back to video call" style={item(true)}>
            <Video size={17} /> Back to Call
          </button>
        )}

        <button onClick={() => onSelectPanel('assistant')} style={item(activePanel === 'assistant')}>
          <Sparkles size={17} /> AI Assistant
        </button>

        <button onClick={() => onSelectPanel('notes')} style={item(activePanel === 'notes')}>
          <NotebookPen size={17} /> AI Notes
        </button>

        {onToggleCaptions && (
          <button onClick={onToggleCaptions} title="Session captions" style={item(captionsOpen)}>
            <Captions size={17} /> Captions
          </button>
        )}

        <button onClick={() => onSelectPanel('whiteboard')} style={item(activePanel === 'whiteboard')}>
          <PenTool size={17} /> Whiteboard
        </button>

        <button onClick={onToggleModules} style={item(modulesOpen)}>
          <Blocks size={17} /> Modules
        </button>

        <button onClick={onToggleReactions} title="Reactions" style={item(reactionBarOpen)}>
          <Smile size={17} /> React
        </button>

        <button onClick={onToggleLock} title="Therapist control" style={item(isLocked)}>
          {isLocked ? <Lock size={17} /> : <LockOpen size={17} />} Control
        </button>

        <button title="Audio & video settings" aria-haspopup="dialog" onClick={onOpenSettings} style={item(false)}>
          <Settings size={17} /> Settings
        </button>
      </div>
    </div>
  )
}
