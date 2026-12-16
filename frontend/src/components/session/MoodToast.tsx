'use client'

// Mood notification for the therapist: what the camera saw on the client's face
// over the last minute and a half (lib/attention-scoring.ts readMood), shown
// when it changes, at most every 3 minutes. Fades after AUTO_HIDE_MS (paused
// while the pointer is over it). "Mute" turns these off for the rest of the
// session in this browser.

import { useEffect, useState } from 'react'
import { BellOff, Smile, X } from 'lucide-react'
import type { MoodReading, MoodState } from '@/lib/attention-scoring'
import { GLASS } from './roomTheme'

const AUTO_HIDE_MS = 12_000

const MOOD_TEXT: Record<MoodState, { title: string; hint: string; edge: string }> = {
  settled: { title: 'Client looks settled', hint: 'Expression and attention are back to their usual level.', edge: GLASS.border },
  positive: { title: 'Client looks positive', hint: 'A good moment to build on what is working.', edge: 'rgba(76,175,120,0.7)' },
  tense: { title: 'Client may be tense', hint: 'Consider checking in or slowing the pace.', edge: 'rgba(245,176,65,0.75)' },
  worried: { title: 'Client may be worried', hint: 'Consider checking in on how they are feeling.', edge: 'rgba(245,176,65,0.75)' },
  low: { title: 'Client may be feeling low', hint: 'Consider a gentle check-in.', edge: 'rgba(245,176,65,0.75)' },
  tired: { title: 'Client may be tired', hint: 'A short break or a more active task may help.', edge: 'rgba(245,176,65,0.75)' },
  disengaged: { title: 'Client attention is low', hint: 'A more interactive activity may help them re-engage.', edge: 'rgba(245,176,65,0.75)' },
  away: { title: 'Client is often out of view', hint: 'They may have stepped away or moved off camera.', edge: GLASS.border },
}

export default function MoodToast({
  reading,
  onDismiss,
  onMute,
}: {
  reading: MoodReading
  onDismiss: () => void
  onMute: () => void
}) {
  const text = MOOD_TEXT[reading.state]
  const [hovered, setHovered] = useState(false)

  useEffect(() => {
    if (hovered) return
    const t = setTimeout(onDismiss, AUTO_HIDE_MS)
    return () => clearTimeout(t)
  }, [hovered, reading.at, onDismiss])

  return (
    <div
      role="status"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        position: 'absolute',
        top: 16,
        left: 16,
        zIndex: 60,
        width: 'min(300px, calc(100% - 32px))',
        padding: '10px 12px',
        display: 'grid',
        gap: 6,
        background: GLASS.bg,
        backdropFilter: GLASS.blur,
        WebkitBackdropFilter: GLASS.blur,
        border: `1px solid ${text.edge}`,
        borderRadius: 14,
        boxShadow: GLASS.shadow,
        color: GLASS.ink,
        animation: 'moodToastIn 0.25s ease',
      }}
    >
      <style>{'@keyframes moodToastIn { from { opacity: 0; transform: translateY(-6px) } to { opacity: 1; transform: none } }'}</style>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Smile size={14} color={GLASS.accentInk} />
        <span style={{ flex: 1, fontSize: 12, fontWeight: 600 }}>{text.title}</span>
        <button
          type="button"
          onClick={onMute}
          title="Mute mood notifications for this session"
          style={{ background: 'transparent', border: 'none', color: GLASS.inkMuted, cursor: 'pointer', padding: 2, display: 'flex' }}
        >
          <BellOff size={13} />
        </button>
        <button
          type="button"
          onClick={onDismiss}
          title="Dismiss"
          style={{ background: 'transparent', border: 'none', color: GLASS.inkMuted, cursor: 'pointer', padding: 2, display: 'flex' }}
        >
          <X size={14} />
        </button>
      </div>

      {reading.cues.length > 0 && (
        <div style={{ fontSize: 12, lineHeight: 1.4, color: GLASS.ink }}>Seen: {reading.cues.join(', ')}</div>
      )}
      <div style={{ fontSize: 12, lineHeight: 1.4, color: GLASS.inkMuted }}>{text.hint}</div>
      <div style={{ fontSize: 10, color: GLASS.inkMuted }}>
        Camera estimate from facial expression
        {reading.attention !== null ? ` · attention ${reading.attention}/100` : ''} · not a diagnosis
      </div>
    </div>
  )
}
