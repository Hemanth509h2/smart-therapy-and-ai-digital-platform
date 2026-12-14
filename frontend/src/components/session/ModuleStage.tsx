'use client'

// Wide session-room canvas for an ACTIVE therapy module.
//
// This is the second of the two intentional module layouts:
//   - SkillDevLayout — the 4 Skill Development modules. Full-screen, chrome-free,
//     deliberately immersive. Not touched by this component, and not legacy.
//   - ModuleStage (here) — the other 21 modules. They are tools used *during* a
//     therapy conversation, so the room keeps its top bar, bottom bar and
//     sidebar panels while the module takes the wide canvas.
//
// Video feeds are NOT drawn here: the session page shows them in its movable
// participants popup, so the module gets the full canvas.

import { useState, type ReactNode } from 'react'
import { X, Lock, Unlock } from 'lucide-react'
import { RC } from './roomTheme'
import { MODULE_CATEGORIES } from '@/lib/modules'
import { ModuleHeaderSlot } from './moduleHeaderSlot'

/** Floor for the activity canvas; below this the stage scrolls instead of squeezing.
    Kept low enough that the whole stage — video row, header, canvas and the
    session room's own bars — fits a laptop viewport at 100% zoom. The canvas
    still grows to fill a taller window; this is only the point at which it stops
    shrinking.

    Raised from 360 alongside the larger camera tiles and type: the activity
    body now needs more room before it starts clipping its own controls. */
const MODULE_MIN_HEIGHT = 450

/** Modules that put their own controls in the top row (via ModuleHeaderSlot),
    so the stage shows one combined bar instead of two stacked ones. */
const OWN_HEADER = new Set(['social-story-sequencing'])

/** Registry lookup: the module's display identity and its category tint. */
function moduleIdentity(moduleId: string | null) {
  for (const cat of MODULE_CATEGORIES) {
    const found = cat.modules.find((m) => m.id === moduleId)
    if (found) {
      return {
        name: found.name,
        emoji: found.emoji,
        desc: found.desc,
        catName: cat.name,
        iconBg: cat.iconBg,
        iconBorder: cat.iconBorder,
        accent: cat.accent,
      }
    }
  }
  return null
}

interface ModuleStageProps {
  activeModule: string | null
  /** No longer rendered (feeds moved to the page's participants popup); kept so callers don't break. */
  selfName?: string
  otherName?: string
  timerStr: string
  onlineCount: number
  isTherapist: boolean
  isLocked: boolean
  onLockToggle: () => void
  onClose: () => void
  /** The module tree itself — the same <ModuleContent/> the sidebar panel uses. */
  children: ReactNode
}

export default function ModuleStage({
  activeModule,
  timerStr,
  onlineCount,
  isTherapist,
  isLocked,
  onLockToggle,
  onClose,
  children,
}: ModuleStageProps) {
  const id = moduleIdentity(activeModule)
  const ownHeader = !!activeModule && OWN_HEADER.has(activeModule)
  const [slot, setSlot] = useState<HTMLElement | null>(null)

  const headerBtn: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 5,
    padding: '5px 10px',
    borderRadius: 10,
    border: `1px solid ${RC.border}`,
    background: RC.panel,
    color: RC.ink,
    fontSize: 13,
    fontWeight: 600,
    cursor: 'pointer',
  }

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        borderRadius: 20,
        overflowY: 'auto',
        overflowX: 'hidden',
        // Light canvas. Modules migrated to moduleMode have their internal
        // colours inverted to dark-on-light to match; they no longer appear in
        // the dark sidebar panel, so there is no second context to satisfy.
        //
        // Deliberately no heavy coloured outline here — a thin neutral border
        // and a soft shadow, matching the top/bottom bar chrome, so the canvas
        // reads as part of the page rather than a boxed-in card.
        background: '#ffffff',
        border: `1px solid ${RC.border}`,
        boxShadow: '0 6px 18px rgba(20,30,40,0.05)',
        display: 'flex',
        flexDirection: 'column',
        // Light-theme overrides for the shared design tokens. Nine modules style
        // controls with `var(--ink-muted)` / `var(--glass-border)`, which are
        // defined globally as translucent WHITE for the dark sidebar panel — on
        // this white canvas those controls rendered invisible (white on white).
        // Scoping the overrides here fixes every one of them at once and leaves
        // the global dark values untouched everywhere else.
        ['--ink-muted' as string]: '#6b7280',
        ['--ink-faint' as string]: '#6b7076', // 5.0:1 on white (was #8b9096, 3.2:1)
        ['--glass-border' as string]: 'rgba(0,0,0,0.10)',
      } as React.CSSProperties}
    >
      {ownHeader ? (
        /* ---- One combined row: the module's own header (portalled into the
            slot) · live status · controls. ---- */
        <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 12, padding: '8px 14px', borderBottom: `1px solid ${RC.border}` }}>
          <div ref={setSlot} style={{ flex: 1, minWidth: 0 }} />
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, flexShrink: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              {isTherapist && (
                <button
                  onClick={onLockToggle}
                  title={isLocked ? 'Client interaction locked' : 'Client can interact'}
                  style={{
                    ...headerBtn,
                    background: isLocked ? RC.tile : RC.tileActive,
                    color: isLocked ? RC.inkMuted : RC.greenDark,
                    borderColor: isLocked ? RC.border : RC.green,
                  }}
                >
                  {isLocked ? <Lock size={13} /> : <Unlock size={13} />}
                  {isLocked ? 'Locked' : 'Unlocked'}
                </button>
              )}
              {isTherapist && (
                <button onClick={onClose} title="Close activity" style={{ ...headerBtn, padding: 6 }}>
                  <X size={14} />
                </button>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ width: 7, height: 7, borderRadius: '50%', background: RC.red, display: 'inline-block' }} />
              <span style={{ fontSize: 13, fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: RC.ink, fontFamily: 'monospace' }}>{timerStr}</span>
              <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 13, fontWeight: 600, color: RC.greenDark }}>
                <span style={{ width: 6, height: 6, borderRadius: '50%', background: RC.green, display: 'inline-block' }} />
                {onlineCount} online
              </span>
            </div>
          </div>
        </div>
      ) : (
      /* ---- Header: ONE row. Module identity (icon, title, category line),
          the live status, then the controls. It used to stack title,
          subtitle and status on three lines, which cost the module ~50px of
          height for no extra information. The module's own title lives here,
          so modules render only their activity body. ---- */
      <div
        style={{
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '7px 12px',
          borderBottom: `1px solid ${RC.border}`,
        }}
      >
        <div
          style={{
            width: 34,
            height: 34,
            borderRadius: 11,
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 20,
            background: id?.iconBg ?? RC.tile,
            border: `1px solid ${id?.iconBorder ?? RC.border}`,
          }}
        >
          {id?.emoji ?? '🎯'}
        </div>
        <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 10, overflow: 'hidden' }}>
          <span
            style={{
              fontSize: 22,
              fontWeight: 800,
              letterSpacing: -0.3,
              lineHeight: 1.2,
              color: id?.accent ?? RC.ink,
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            {id?.name ?? 'Activity'}
          </span>
          <span
            style={{
              fontSize: 14.5,
              fontWeight: 600,
              color: RC.inkMuted,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              minWidth: 0,
            }}
          >
            {id ? `${id.catName} · ${id.desc}` : ''}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexShrink: 0 }}>
          <span style={{ width: 7, height: 7, borderRadius: '50%', background: RC.red, display: 'inline-block' }} />
          <span style={{ fontSize: 13.5, fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: RC.ink, fontFamily: 'monospace' }}>
            {timerStr}
          </span>
          <span style={{ width: 1, height: 11, background: RC.border, display: 'inline-block' }} />
          <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 13.5, fontWeight: 600, color: RC.greenDark }}>
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: RC.green, display: 'inline-block' }} />
            {onlineCount} online
          </span>
        </div>

        {isTherapist && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexShrink: 0 }}>
            <button
              onClick={onLockToggle}
              title={isLocked ? 'Client interaction locked' : 'Client can interact'}
              style={{
                ...headerBtn,
                background: isLocked ? RC.tile : RC.tileActive,
                color: isLocked ? RC.inkMuted : RC.greenDark,
                borderColor: isLocked ? RC.border : RC.green,
              }}
            >
              {isLocked ? <Lock size={13} /> : <Unlock size={13} />}
              {isLocked ? 'Locked' : 'Unlocked'}
            </button>
            <button onClick={onClose} title="Close activity" style={{ ...headerBtn, padding: 6 }}>
              <X size={14} />
            </button>
          </div>
        )}
      </div>

      )}

      {/* ---- The module itself, full canvas width ---- */}
      <div
        className="module-stage-body"
        style={{
          flex: 1,
          minHeight: 0,
          padding: '10px 16px 12px',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        {/* Grows to fill a tall window, but never shrinks below a workable
            height — that floor is what stops the packed-in look. */}
        <div style={{ flex: '1 0 auto', minHeight: MODULE_MIN_HEIGHT, display: 'flex', flexDirection: 'column' }}>
          <ModuleHeaderSlot.Provider value={ownHeader ? slot : null}>
            {children}
          </ModuleHeaderSlot.Provider>
        </div>
      </div>
    </div>
  )
}
