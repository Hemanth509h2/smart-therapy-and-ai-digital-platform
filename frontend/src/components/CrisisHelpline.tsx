'use client'

// Crisis resources (India). One place for the helpline numbers and wording so
// every surface — the join card, waiting room, session room, session-ended
// page, Help and the therapist's AI risk alert — says the same thing. The
// wording follows content/terms.ts ("STAAD is not an emergency service…").
//
// Styling inherits the surrounding text colour (currentColor + translucent
// greys) so the same component reads on the light join card, the dark
// session-ended page and the STAAD design-system pages without per-page props.

import { useState } from 'react'
import { LifeBuoy, Phone } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'

export const CRISIS_LINES = [
  {
    name: 'Emergency services',
    detail: 'Police, ambulance, fire — anywhere in India',
    numbers: [{ label: '112', tel: '112' }],
  },
  {
    name: 'Tele-MANAS mental health helpline',
    detail: 'Government of India · free · 24×7 · many Indian languages',
    numbers: [
      { label: '14416', tel: '14416' },
      { label: '1-800-891-4416', tel: '18008914416' },
    ],
  },
] as const

const NOT_EMERGENCY =
  'STAAD is not an emergency service. If you or someone you know is in crisis or at risk of harm, contact emergency services immediately.'

const box: React.CSSProperties = {
  borderRadius: 14,
  border: '1px solid rgba(127,127,127,0.35)',
  background: 'rgba(127,127,127,0.08)',
  color: 'inherit',
  textAlign: 'left',
}

const telLink: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  minHeight: 32,
  padding: '4px 10px',
  borderRadius: 999,
  border: '1px solid rgba(127,127,127,0.45)',
  color: 'inherit',
  fontWeight: 700,
  fontSize: 14,
  textDecoration: 'none',
  fontVariantNumeric: 'tabular-nums',
}

/** The helpline list with tap-to-call links. */
export function CrisisLines() {
  return (
    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
      {CRISIS_LINES.map((line) => (
        <li key={line.name}>
          <div style={{ fontWeight: 600, fontSize: 14 }}>{line.name}</div>
          <div style={{ fontSize: 12.5, opacity: 0.85, marginBottom: 6 }}>{line.detail}</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {line.numbers.map((n) => (
              <a key={n.tel} href={`tel:${n.tel}`} style={telLink} aria-label={`Call ${line.name} on ${n.label}`}>
                <Phone size={14} aria-hidden /> {n.label}
              </a>
            ))}
          </div>
        </li>
      ))}
    </ul>
  )
}

/**
 * Inline crisis card. `compact` is a single calm line for tight spaces (the
 * join card, waiting room); the full card lists every number.
 */
export default function CrisisHelpline({
  compact = false,
  className,
  style,
}: {
  compact?: boolean
  className?: string
  style?: React.CSSProperties
}) {
  if (compact) {
    return (
      <aside
        aria-label="Urgent help"
        className={className}
        style={{ ...box, padding: '10px 12px', fontSize: 12.5, lineHeight: 1.55, ...style }}
      >
        <strong style={{ fontWeight: 600 }}>Need urgent help?</strong> STAAD is not an emergency service. In an
        emergency call{' '}
        <a href="tel:112" style={{ color: 'inherit', fontWeight: 700 }}>112</a>. For mental health support, call
        Tele-MANAS on{' '}
        <a href="tel:14416" style={{ color: 'inherit', fontWeight: 700 }}>14416</a> or{' '}
        <a href="tel:18008914416" style={{ color: 'inherit', fontWeight: 700 }}>1-800-891-4416</a> (free, 24×7).
      </aside>
    )
  }
  return (
    <section
      aria-labelledby="crisis-help-title"
      className={className}
      style={{ ...box, padding: '14px 16px', fontSize: 13.5, lineHeight: 1.55, ...style }}
    >
      <h2 id="crisis-help-title" style={{ margin: 0, fontSize: 15, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 8 }}>
        <LifeBuoy size={16} aria-hidden /> Need urgent help?
      </h2>
      <p style={{ margin: '6px 0 12px' }}>{NOT_EMERGENCY}</p>
      <CrisisLines />
    </section>
  )
}

/** Shared dialog shell for the crisis panels (above the session room popups). */
function CrisisDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  children: React.ReactNode
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        overlayClassName="z-[130]"
        className="staad-ui ds-dialog z-[130] gap-0 p-0 sm:max-w-md"
      >
        <div className="px-6 pb-3 pt-6 pr-12">
          <DialogTitle className="ds-title text-[22px] leading-tight">{title}</DialogTitle>
          <DialogDescription className="mt-1.5 text-[13.5px] leading-relaxed" style={{ color: 'var(--ds-muted, var(--muted))' }}>
            {description}
          </DialogDescription>
        </div>
        <div className="max-h-[66vh] overflow-y-auto px-6 pb-6" style={{ color: 'var(--ink)' }}>
          {children}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Client-facing "Need urgent help?" button that opens the helplines. Small,
 * readable and quiet, so it is always reachable without pulling attention
 * away from the session.
 */
export function CrisisHelpButton({ style }: { style?: React.CSSProperties }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '7px 12px',
          borderRadius: 999,
          border: '1px solid rgba(0,0,0,0.12)',
          background: 'rgba(255,255,255,0.94)',
          color: '#2b2f33',
          fontSize: 12.5,
          fontWeight: 600,
          cursor: 'pointer',
          boxShadow: '0 4px 14px rgba(0,0,0,0.12)',
          ...style,
        }}
      >
        <LifeBuoy size={14} aria-hidden /> Need urgent help?
      </button>
      <CrisisDialog
        open={open}
        onOpenChange={setOpen}
        title="Need urgent help?"
        description={NOT_EMERGENCY}
      >
        <CrisisLines />
        <p style={{ margin: '14px 0 0', fontSize: 13, lineHeight: 1.55, opacity: 0.85 }}>
          You can also tell your therapist how you are feeling at any time.
        </p>
      </CrisisDialog>
    </>
  )
}

const THERAPIST_CHECKLIST = [
  ['Stay with the client.', 'Keep the call going; don’t end the session abruptly.'],
  ['Assess immediacy.', 'Ask directly about thoughts of harm, any plan, access to means and timing.'],
  ['Share the helplines.', 'Read out the numbers below so the client has them after the call.'],
  ['If risk is imminent, get help now.', 'Involve their emergency contact or call emergency services (112). Confirm where the client is.'],
  ['Document.', 'Record what was said, your assessment and every action you took.'],
] as const

/**
 * Therapist-only panel opened from the AI copilot's risk alert: a short
 * crisis checklist plus the helplines to share. Never shown to clients.
 */
export function CrisisProtocolDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <CrisisDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Crisis protocol"
      description="The AI flagged a possible risk indicator. It can be wrong — review the transcript and use your clinical judgement."
    >
      <ol style={{ margin: 0, paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13.5, lineHeight: 1.5 }}>
        {THERAPIST_CHECKLIST.map(([head, body]) => (
          <li key={head}>
            <strong style={{ fontWeight: 600 }}>{head}</strong> {body}
          </li>
        ))}
      </ol>
      <div style={{ ...box, padding: '12px 14px', marginTop: 16 }}>
        <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', opacity: 0.8, marginBottom: 8 }}>
          Helplines to share (India)
        </div>
        <CrisisLines />
      </div>
    </CrisisDialog>
  )
}
