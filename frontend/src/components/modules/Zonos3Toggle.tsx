'use client'

// "HD" switch for the on-device ZONOS3 voice (lib/voice/zonos3.ts).
//
// Unlike the EN/हिं/తె language switch, this is NOT synced through Firestore:
// it changes only the browser it is clicked in, because it downloads ~1 GB of
// model weights onto that device and runs them on its GPU. Each participant
// opts in for themselves.

import { setZonos3Enabled, useZonos3, hasWebGpu, loadZonos3 } from '@/lib/voice/zonos3'
import { staadCancel } from '@/lib/voice/staadVoice'

function percent(loaded: number, total: number): string {
  return total > 0 ? `${Math.min(99, Math.floor((loaded / total) * 100))}%` : '…'
}

export default function Zonos3Toggle() {
  const z = useZonos3()

  const unavailable = z.status === 'unsupported'
  const label =
    z.enabled && z.status === 'loading'
      ? percent(z.progress?.loaded ?? 0, z.progress?.total ?? 0)
      : 'HD'
  const active = z.enabled && z.status === 'ready'
  const title = unavailable
    ? `HD voice needs WebGPU, which this browser does not offer. ${z.error ?? ''}`.trim()
    : z.status === 'error' && z.enabled
      ? `HD voice failed to load: ${z.error ?? 'unknown error'}. Click to turn it off.`
      : z.enabled
        ? z.status === 'ready'
          ? 'HD voice on (on-device ZONOS3). Click to go back to the browser voice.'
          : 'Downloading the HD voice model to this device. The browser voice is used until it is ready.'
        : 'HD voice: a natural Hindi/Telugu/English voice generated on this device. ' +
          'First use downloads about 1 GB (cached afterwards) and needs a recent Chrome or Edge. Only this device changes.'

  return (
    <button
      type="button"
      title={title}
      aria-pressed={z.enabled}
      disabled={unavailable && !z.enabled}
      onClick={() => {
        if (!z.enabled && !hasWebGpu()) {
          // Not persisted as an opt-in; this only marks the state unsupported
          // so the button greys out and its tooltip says why.
          void loadZonos3()
          return
        }
        staadCancel()
        setZonos3Enabled(!z.enabled)
      }}
      style={{
        border: 'none',
        cursor: unavailable && !z.enabled ? 'not-allowed' : 'pointer',
        borderRadius: 999,
        padding: '3px 8px',
        fontSize: 9,
        fontWeight: 800,
        minWidth: 30,
        background: active
          ? 'rgba(74,124,111,0.35)'
          : z.enabled && z.status === 'error'
            ? 'rgba(194,65,12,0.25)'
            : 'rgba(255,255,255,0.06)',
        color: active ? '#cfe6df' : unavailable ? 'rgba(255,255,255,0.2)' : 'rgba(255,255,255,0.45)',
        transition: 'all 0.15s',
      }}
    >
      {label}
    </button>
  )
}
