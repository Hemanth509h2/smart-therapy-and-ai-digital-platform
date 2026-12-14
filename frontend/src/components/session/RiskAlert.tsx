'use client'

// Therapist-only AI copilot risk alert (AIAssistantPanel / AIAssistantPopup).
// Readable at a glance, and it opens the crisis protocol: a short checklist
// plus the helplines to share. Never rendered for clients.

import { useState } from 'react'
import { AlertTriangle, ChevronRight } from 'lucide-react'
import { CrisisProtocolDialog } from '@/components/CrisisHelpline'

export default function RiskAlert() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <div
        role="alert"
        style={{
          background: 'rgba(232,137,122,0.2)',
          border: '1px solid rgba(232,137,122,0.55)',
          borderRadius: 12,
          padding: '10px 12px',
          marginBottom: 10,
          color: '#FFE3DC',
          fontSize: 13.5,
          lineHeight: 1.5,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2, color: '#FFB4A6' }} aria-hidden />
          <div>
            <strong style={{ fontWeight: 700, color: '#fff' }}>Risk indicator detected.</strong> Review the transcript and
            follow your crisis protocol if appropriate.
          </div>
        </div>
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-haspopup="dialog"
          style={{
            marginTop: 8,
            marginLeft: 24,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            padding: '6px 12px',
            borderRadius: 999,
            border: 'none',
            background: '#fff',
            color: '#7a2617',
            fontSize: 13,
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          Open crisis protocol <ChevronRight size={14} aria-hidden />
        </button>
      </div>
      <CrisisProtocolDialog open={open} onOpenChange={setOpen} />
    </>
  )
}
