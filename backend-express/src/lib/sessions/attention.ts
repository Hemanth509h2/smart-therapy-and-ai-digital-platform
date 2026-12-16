// The camera-derived attention summary the therapist's browser sends with an
// AI insight request (frontend/src/lib/attention-scoring.ts, AttentionSummary).
//
// It is computed in the therapist's browser, so it is untrusted input: every
// field is checked here, numbers are clamped, and anything unexpected is
// dropped. Only these numbers ever reach the AI service; no frame, landmark or
// image is sent by the browser at all.

export interface AttentionIndicators {
  status: 'available' | 'unavailable'
  windowMinutes: number
  coveredSeconds?: number
  samples?: number
  meanScore?: number
  band?: 'low' | 'moderate' | 'high'
  facePresentPct?: number
  headForwardPct?: number | null
  gazeCentredPct?: number | null
  lookAwayEpisodes?: number
  prolongedEyeClosures?: number
  yawns?: number
  trend?: 'rising' | 'falling' | 'steady' | null
}

/** Fewer samples than this (about 30s at one per 1.5s) are not a summary. */
const MIN_SAMPLES = 20

function int(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.max(min, Math.min(max, Math.round(value)))
}

function pct(value: unknown): number | null {
  return int(value, 0, 100)
}

function band(score: number): 'low' | 'moderate' | 'high' {
  return score < 40 ? 'low' : score >= 80 ? 'high' : 'moderate'
}

/**
 * Check a request's `attention` field. Returns an `unavailable` record when it
 * is missing or malformed, so the AI is told so rather than guessing.
 */
export function sanitizeAttention(raw: unknown, windowMinutes: number): AttentionIndicators {
  const unavailable: AttentionIndicators = { status: 'unavailable', windowMinutes }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return unavailable
  const a = raw as Record<string, unknown>
  const samples = int(a.samples, 0, 100_000)
  const meanScore = pct(a.meanScore)
  const facePresentPct = pct(a.facePresentPct)
  if (samples === null || samples < MIN_SAMPLES || meanScore === null || facePresentPct === null) return unavailable
  const trend = a.trend === 'rising' || a.trend === 'falling' || a.trend === 'steady' ? a.trend : null
  return {
    status: 'available',
    windowMinutes,
    coveredSeconds: int(a.coveredSeconds, 0, 24 * 60 * 60) ?? 0,
    samples,
    meanScore,
    // Derived here, not trusted from the browser, so it always matches the score.
    band: band(meanScore),
    facePresentPct,
    headForwardPct: pct(a.headForwardPct),
    gazeCentredPct: pct(a.gazeCentredPct),
    lookAwayEpisodes: int(a.lookAwayEpisodes, 0, 10_000) ?? 0,
    prolongedEyeClosures: int(a.prolongedEyeClosures, 0, 10_000) ?? 0,
    yawns: int(a.yawns, 0, 10_000) ?? 0,
    trend,
  }
}
