'use client'
import { doc, updateDoc, arrayUnion, serverTimestamp } from 'firebase/firestore'
import { db } from '@/lib/firestore'

// A single meaningful thing the client/therapist did inside a therapy module.
// These accumulate on the persistent `sessions/{id}` doc (alongside the
// transcript) so the end-of-session report generator can describe what
// actually happened in each activity — not just what was said.
interface ModuleEvent {
  module: string // module id, e.g. 'virtual-shop'
  type: string // short machine label, e.g. 'purchase_completed'
  detail: string // human-readable summary for the report
  /** Numbers for the report's quantitative section (backend lib/reports/stats.ts). */
  metrics?: ModuleEventMetrics
  timestamp: number
}

// Measured values only, never estimates. Every field is optional: set the ones
// the activity actually knows.
export interface ModuleEventMetrics {
  /** Points or correct answers. With `max`, read as score/max. */
  score?: number
  max?: number
  /** Accuracy the activity computed itself, 0-100. */
  accuracyPct?: number
  /** One answer: right or wrong. Counted into the module's accuracy. */
  correct?: boolean
  /** Wrong attempts, misses, wall bumps... */
  errors?: number
  /** A feeling the client reported, and when relative to the activity. */
  mood?: string
  moodWhen?: 'before' | 'after' | 'check_in'
}

// Firestore refuses undefined values, so unset metrics are dropped.
function cleanMetrics(m: ModuleEventMetrics | undefined): ModuleEventMetrics | undefined {
  if (!m) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(m)) {
    if (typeof v === 'number' ? Number.isFinite(v) : v !== undefined && v !== null && v !== '') out[k] = v
  }
  return Object.keys(out).length ? (out as ModuleEventMetrics) : undefined
}

// Append one event to the session timeline. Fire-and-forget: a logging failure
// must never break the live module, so errors are swallowed (warned only).
// Call this from the single browser that performs the action (the actor's
// handler) to avoid duplicate entries from the synced participant.
export async function logModuleEvent(
  sessionId: string,
  event: Omit<ModuleEvent, 'timestamp'>
): Promise<void> {
  if (!sessionId) return
  const { metrics, ...rest } = event
  const clean = cleanMetrics(metrics)
  try {
    await updateDoc(doc(db, 'sessions', sessionId), {
      moduleEvents: arrayUnion({ ...rest, ...(clean ? { metrics: clean } : {}), timestamp: Date.now() }),
      moduleEventsLastUpdated: serverTimestamp(),
    })
  } catch (e) {
    console.warn('[sessionEvents] Failed to log module event:', e)
  }
}
