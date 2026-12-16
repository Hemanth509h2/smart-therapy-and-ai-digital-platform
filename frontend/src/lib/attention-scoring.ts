import type { RemoteParticipant } from 'livekit-client'

/**
 * Pure logic behind attention scoring — role resolution, head pose, and the
 * rolling-window score.
 *
 * Deliberately free of React and of any browser/LiveKit runtime import so the
 * privacy-critical decisions here are directly unit-testable. The stateful
 * wiring lives in src/hooks/useAttentionScoring.ts.
 */

/** Rolling window the score is computed over. Step 4 calls for 10-15s. */
const WINDOW_MS = 12_000

/**
 * Head-pose tolerance for "forward-facing", in degrees. Generous on purpose:
 * this measures rough engagement, and a child glancing down at a worksheet or
 * shifting in their seat is not inattentive. Better to under-report distraction
 * than to hand a therapist a score that punishes normal movement.
 */
const MAX_YAW_DEG = 25
const MAX_PITCH_DEG = 20

export interface AttentionSample {
  t: number
  /** That frame's weighted score, 0-100 (frameAttentionScore below). */
  score: number
}

/** Read the signed role claim published as LiveKit participant metadata. */
export function parseRole(metadata?: string): string | null {
  if (!metadata) return null
  try {
    const parsed = JSON.parse(metadata) as { role?: unknown }
    return typeof parsed.role === 'string' ? parsed.role : null
  } catch {
    return null
  }
}

/**
 * Resolve the one participant positively confirmed as the client.
 *
 * Returns null — meaning "do not run" — when the role is missing, unparseable,
 * or ambiguous. Ambiguity is treated as failure rather than picking a
 * candidate: with a supervisor or a second joiner in the room, guessing wrong
 * means analysing someone who did not consent to it.
 */
export function resolveClientParticipant(
  participants: RemoteParticipant[]
): { participant: RemoteParticipant | null; reason: string } {
  const clients = participants.filter((p) => parseRole(p.metadata) === 'client')

  if (clients.length === 0) {
    const seen = participants.length
      ? participants
          .map((p) => `${p.identity}:${parseRole(p.metadata) ?? 'no-role'}`)
          .join(', ')
      : 'none'
    return { participant: null, reason: `no role-confirmed client (remotes: ${seen})` }
  }
  if (clients.length > 1) {
    return {
      participant: null,
      reason: `ambiguous: ${clients.length} participants claim role=client`,
    }
  }
  return { participant: clients[0], reason: 'ok' }
}

/**
 * Head pose from the Face Landmarker's facial transformation matrix — the
 * model's own built-in pose estimate, not geometry derived by hand.
 *
 * MediaPipe returns a COLUMN-major 4x4, so the element at (row r, col c) is
 * data[c * 4 + r].
 */
export function isForwardFacing(matrix: ArrayLike<number>): boolean {
  const r20 = matrix[2]
  const r21 = matrix[6]
  const r22 = matrix[10]

  const yaw = Math.atan2(-r20, Math.hypot(r21, r22)) * (180 / Math.PI)
  const pitch = Math.atan2(r21, r22) * (180 / Math.PI)

  // Pitch wraps near ±180° when the matrix is expressed with an inverted
  // forward axis; fold it back so an upright head reads as ~0.
  const foldedPitch = Math.abs(pitch) > 90 ? 180 - Math.abs(pitch) : Math.abs(pitch)

  return Math.abs(yaw) <= MAX_YAW_DEG && foldedPitch <= MAX_PITCH_DEG
}

/**
 * Mean of the per-frame weighted scores in the trailing window (face present,
 * head forward, eyes on the screen, eyes open, no yawn; see
 * frameAttentionScore). Returns the surviving window alongside the score so
 * the caller can prune in the same pass.
 *
 * Null score means "not enough data yet" — distinct from 0, which is a real
 * observation that the client was not attentive.
 */
export function computeAttentionScore(
  samples: AttentionSample[],
  now: number,
  windowMs: number = WINDOW_MS
): { score: number | null; window: AttentionSample[] } {
  const window = samples.filter((s) => s.t >= now - windowMs)
  if (window.length === 0) return { score: null, window }
  const total = window.reduce((sum, s) => sum + s.score, 0)
  return { score: Math.round(total / window.length), window }
}

// ────────────────────────────────────────────────────────────────────────────
// Richer per-frame signals: gaze, eye closure, yawns, and a weighted score.
//
// Adapted from the techniques in AI Visual Attention Monitoring System
// (https://github.com/harhyd07-oss/AI_Visual_Attention_Monitoring_System):
// the eye-aspect ratio for eye closure, the iris position between the eye
// corners for gaze, the mouth-open ratio for yawns, and its weighted
// face/head/gaze/eyes/yawn attention score with LOW (<40) and HIGH (>=80)
// bands. Re-written here as pure functions over the landmarks the hook already
// gets, so the client's video still goes through one landmarker and one
// consent and role gate.
//
// Not ported: blink rate. It needs video-rate frames (two closed frames in a
// row), and the hook samples every 1.5s to keep the therapist's CPU free during
// the call, so every blink would be missed and the rate would always read low.
// Prolonged eye closure (>=2s) and yawns (>=1s) do survive 1.5s sampling, but
// coarsely: a closure is counted only once it spans about three samples.
// ────────────────────────────────────────────────────────────────────────────

/** A normalised Face Landmarker point. */
export interface Landmark {
  x: number
  y: number
  z?: number
}

/** Eye-aspect ratio below this means the eyes are closed. */
const EAR_CLOSED = 0.21
/**
 * Iris position across the eye (0 = one corner, 1 = the other) outside this
 * band means the client is looking to the side. Only "centre vs away" is used,
 * so the direction of a mirrored or unmirrored feed does not matter.
 */
const GAZE_CENTRE_MIN = 0.35
const GAZE_CENTRE_MAX = 0.65
/** Mouth-open ratio hysteresis and hold time for a yawn. */
const YAWN_OPEN = 0.6
const YAWN_CLOSE = 0.45
const YAWN_MIN_MS = 1_000
/** Eyes closed at least this long count as a prolonged closure. */
const PROLONGED_CLOSURE_MS = 2_000

/**
 * Weights of the per-frame score. The source repo also gives blink rate 3%;
 * that share goes to "no yawn" here, since blink rate is not measured.
 */
const SCORE_WEIGHTS = { face: 30, head: 25, gaze: 25, eyesOpen: 15, noYawn: 5 } as const

/** Attention bands for a 0-100 score. */
export const ATTENTION_LOW_BELOW = 40
export const ATTENTION_HIGH_FROM = 80

export type AttentionBand = 'low' | 'moderate' | 'high'

export function attentionBand(score: number): AttentionBand {
  if (score < ATTENTION_LOW_BELOW) return 'low'
  if (score >= ATTENTION_HIGH_FROM) return 'high'
  return 'moderate'
}

function dist(a: Landmark, b: Landmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

/** Mean eye-aspect ratio of both eyes, or null when landmarks are missing. */
export function eyeAspectRatio(landmarks: ArrayLike<Landmark>): number | null {
  const ear = (idx: readonly number[]) => {
    const p = idx.map((i) => landmarks[i])
    if (p.some((point) => !point)) return null
    const horizontal = dist(p[0], p[3])
    if (horizontal === 0) return null
    return (dist(p[1], p[5]) + dist(p[2], p[4])) / (2 * horizontal)
  }
  const right = ear([33, 160, 158, 133, 153, 144])
  const left = ear([362, 385, 387, 263, 373, 380])
  if (right === null || left === null) return null
  return (right + left) / 2
}

/**
 * Where each iris sits between its eye's corners, 0-1, or null when the model
 * gave no iris landmarks (it needs all 478 points).
 */
export function gazeRatios(landmarks: ArrayLike<Landmark>): { right: number; left: number } | null {
  if (landmarks.length < 478) return null
  const ratio = (cornerA: number, cornerB: number, iris: readonly number[]) => {
    const a = landmarks[cornerA]
    const b = landmarks[cornerB]
    const lo = Math.min(a.x, b.x)
    const width = Math.abs(a.x - b.x)
    if (width === 0) return null
    const irisX = iris.reduce((sum, i) => sum + landmarks[i].x, 0) / iris.length
    return (irisX - lo) / width
  }
  const right = ratio(33, 133, [469, 470, 471, 472])
  const left = ratio(263, 362, [474, 475, 476, 477])
  if (right === null || left === null) return null
  return { right, left }
}

/**
 * True when the client looks roughly at the screen. One eye off-centre while
 * the other is centred counts as looking away (as in the source repo); the two
 * eyes pointing opposite ways is treated as noise and counts as centred.
 */
export function isGazeCentred(ratios: { right: number; left: number }): boolean {
  const side = (r: number) => (r < GAZE_CENTRE_MIN ? -1 : r > GAZE_CENTRE_MAX ? 1 : 0)
  const r = side(ratios.right)
  const l = side(ratios.left)
  if (r === 0 && l === 0) return true
  if (r !== 0 && l !== 0 && r !== l) return true
  return false
}

/** Lip gap over mouth width, or null when landmarks are missing. */
export function mouthOpenRatio(landmarks: ArrayLike<Landmark>): number | null {
  const upper = landmarks[13]
  const lower = landmarks[14]
  const left = landmarks[78]
  const right = landmarks[308]
  if (!upper || !lower || !left || !right) return null
  const width = dist(left, right)
  if (width === 0) return null
  return dist(upper, lower) / width
}

/** One frame's observations, before any state across frames is applied. */
export interface FrameSignals {
  facePresent: boolean
  /** null when no face (or no pose) was found. */
  headForward: boolean | null
  gazeCentred: boolean | null
  eyesClosed: boolean | null
  mouthOpen: number | null
}

export function extractFrameSignals(
  landmarks: ArrayLike<Landmark> | undefined,
  matrix: ArrayLike<number> | undefined
): FrameSignals {
  if (!landmarks || landmarks.length === 0) {
    return { facePresent: false, headForward: null, gazeCentred: null, eyesClosed: null, mouthOpen: null }
  }
  const ear = eyeAspectRatio(landmarks)
  const gaze = gazeRatios(landmarks)
  return {
    facePresent: true,
    headForward: matrix && matrix.length >= 16 ? isForwardFacing(matrix) : null,
    gazeCentred: gaze ? isGazeCentred(gaze) : null,
    eyesClosed: ear === null ? null : ear < EAR_CLOSED,
    mouthOpen: mouthOpenRatio(landmarks),
  }
}

/**
 * Per-frame weighted score, 0-100. A signal that could not be measured on a
 * frame with a face present (say, no iris landmarks) neither adds nor costs
 * points: the remaining weights are scaled up to fill 100.
 */
export function frameAttentionScore(signals: FrameSignals, yawning: boolean): number {
  if (!signals.facePresent) return 0
  let earned = SCORE_WEIGHTS.face
  let possible = SCORE_WEIGHTS.face
  const add = (ok: boolean | null, weight: number) => {
    if (ok === null) return
    possible += weight
    if (ok) earned += weight
  }
  add(signals.headForward, SCORE_WEIGHTS.head)
  add(signals.gazeCentred, SCORE_WEIGHTS.gaze)
  add(signals.eyesClosed === null ? null : !signals.eyesClosed, SCORE_WEIGHTS.eyesOpen)
  add(signals.mouthOpen === null ? null : !yawning, SCORE_WEIGHTS.noYawn)
  return Math.round((earned / possible) * 100)
}

/**
 * State carried across samples: prolonged eye closure and yawns, each counted
 * once per episode.
 */
export class BehaviourTracker {
  private closedSince: number | null = null
  private closureCounted = false
  private mouthOpenSince: number | null = null
  private yawning = false

  /** Feed one sample; returns what started on it. */
  update(signals: FrameSignals, t: number): { yawning: boolean; prolongedClosure: boolean; yawnStarted: boolean } {
    let prolongedClosure = false
    if (signals.eyesClosed) {
      if (this.closedSince === null) {
        this.closedSince = t
        this.closureCounted = false
      }
      if (!this.closureCounted && t - this.closedSince >= PROLONGED_CLOSURE_MS) {
        this.closureCounted = true
        prolongedClosure = true
      }
    } else {
      this.closedSince = null
      this.closureCounted = false
    }

    let yawnStarted = false
    const mouth = signals.mouthOpen
    if (mouth === null) {
      this.mouthOpenSince = null
      this.yawning = false
    } else if (this.yawning) {
      if (mouth < YAWN_CLOSE) {
        this.yawning = false
        this.mouthOpenSince = null
      }
    } else if (mouth >= YAWN_OPEN) {
      if (this.mouthOpenSince === null) this.mouthOpenSince = t
      else if (t - this.mouthOpenSince >= YAWN_MIN_MS) {
        this.yawning = true
        yawnStarted = true
      }
    } else {
      this.mouthOpenSince = null
    }
    return { yawning: this.yawning, prolongedClosure, yawnStarted }
  }

  reset() {
    this.closedSince = null
    this.closureCounted = false
    this.mouthOpenSince = null
    this.yawning = false
  }
}

/** One stored sample of the longer window the AI summary is built from. */
export interface BehaviourSample {
  t: number
  score: number
  signals: FrameSignals
  prolongedClosure: boolean
  yawnStarted: boolean
}

/**
 * What the AI copilot is told about the client's visual attention over the
 * transcript window. Numbers only: no frame, landmark or image ever leaves the
 * browser. Percentages are null when nothing could be measured.
 */
export interface AttentionSummary {
  windowMinutes: number
  /** Seconds between the first and last sample actually used. */
  coveredSeconds: number
  samples: number
  meanScore: number
  band: AttentionBand
  /** Share of samples with the client's face in view. */
  facePresentPct: number
  /** Of samples with a face: head turned towards the screen. */
  headForwardPct: number | null
  /** Of samples with a face and visible irises: eyes on the screen. */
  gazeCentredPct: number | null
  /** Times the gaze moved from the screen to the side. */
  lookAwayEpisodes: number
  prolongedEyeClosures: number
  yawns: number
  /** Second half of the window against the first; null with too few samples. */
  trend: 'rising' | 'falling' | 'steady' | null
}

/** Fewer samples than this (about 30s) make no summary. */
export const MIN_SUMMARY_SAMPLES = 20
/** A change in mean score smaller than this between halves reads as steady. */
const TREND_DELTA = 10

function pct(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 100) : null
}

/**
 * Summarise the trailing window. Returns null with too little data, so the AI
 * hears "unavailable" rather than a made-up zero.
 */
export function summariseAttention(
  samples: BehaviourSample[],
  now: number,
  windowMinutes: number
): AttentionSummary | null {
  const window = samples.filter((s) => s.t >= now - windowMinutes * 60_000)
  if (window.length < MIN_SUMMARY_SAMPLES) return null
  const mean = (list: BehaviourSample[]) => list.reduce((sum, s) => sum + s.score, 0) / list.length
  const meanScore = Math.round(mean(window))

  const withFace = window.filter((s) => s.signals.facePresent)
  const withHead = withFace.filter((s) => s.signals.headForward !== null)
  const withGaze = withFace.filter((s) => s.signals.gazeCentred !== null)

  let lookAwayEpisodes = 0
  let lastGaze: boolean | null = null
  for (const s of withGaze) {
    if (lastGaze === true && s.signals.gazeCentred === false) lookAwayEpisodes++
    lastGaze = s.signals.gazeCentred
  }

  const half = Math.floor(window.length / 2)
  const delta = mean(window.slice(half)) - mean(window.slice(0, half))
  const trend = delta >= TREND_DELTA ? 'rising' : delta <= -TREND_DELTA ? 'falling' : 'steady'

  return {
    windowMinutes,
    coveredSeconds: Math.round((window[window.length - 1].t - window[0].t) / 1000),
    samples: window.length,
    meanScore,
    band: attentionBand(meanScore),
    facePresentPct: pct(withFace.length, window.length) ?? 0,
    headForwardPct: pct(withHead.filter((s) => s.signals.headForward).length, withHead.length),
    gazeCentredPct: pct(withGaze.filter((s) => s.signals.gazeCentred).length, withGaze.length),
    lookAwayEpisodes,
    prolongedEyeClosures: window.filter((s) => s.prolongedClosure).length,
    yawns: window.filter((s) => s.yawnStarted).length,
    trend,
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Mood cues for the therapist: facial-expression and engagement signals from
// the same landmarker, turned into an occasional notification.
//
// These are camera estimates of what the face shows (a smile, a furrowed
// brow), not a reading of what the client feels. They stay in the therapist's
// browser: nothing here is persisted or sent anywhere.
// ────────────────────────────────────────────────────────────────────────────

/** Face Landmarker blendshape scores (0-1) by category name. */
export type Blendshapes = Record<string, number>

export function blendshapeMap(
  categories: ReadonlyArray<{ categoryName: string; score: number }> | undefined
): Blendshapes | null {
  if (!categories || categories.length === 0) return null
  const map: Blendshapes = {}
  for (const c of categories) map[c.categoryName] = c.score
  return map
}

export type ExpressionCue = 'smile' | 'frown' | 'browTension' | 'browRaise' | 'lipPress'

/**
 * Each cue's blendshapes and the score above which it counts as showing.
 * Starting points, not calibrated per person: the per-session baseline below
 * keeps a client whose resting face scores high from reading as that cue all
 * session.
 */
const EXPRESSION_CUES: Record<ExpressionCue, { shapes: readonly string[]; threshold: number }> = {
  smile: { shapes: ['mouthSmileLeft', 'mouthSmileRight'], threshold: 0.45 },
  frown: { shapes: ['mouthFrownLeft', 'mouthFrownRight'], threshold: 0.25 },
  browTension: { shapes: ['browDownLeft', 'browDownRight'], threshold: 0.4 },
  browRaise: { shapes: ['browInnerUp'], threshold: 0.45 },
  lipPress: { shapes: ['mouthPressLeft', 'mouthPressRight'], threshold: 0.35 },
}
/** A cue must also beat the client's own running average by this much. */
const BASELINE_MARGIN = 0.15
/** Weight of each new sample in the running average: about 5 minutes at 1.5s. */
const BASELINE_ALPHA = 0.005

/** A cue counts for the window when it shows in at least this share of face samples. */
const CUE_SHARE = 0.35

export function cueLevels(shapes: Blendshapes): Record<ExpressionCue, number> {
  const out = {} as Record<ExpressionCue, number>
  for (const [cue, def] of Object.entries(EXPRESSION_CUES) as Array<[ExpressionCue, (typeof EXPRESSION_CUES)[ExpressionCue]]>) {
    out[cue] = def.shapes.reduce((sum, s) => sum + (shapes[s] ?? 0), 0) / def.shapes.length
  }
  return out
}

/** Which expression cues a frame shows, against the client's running baseline. */
export class ExpressionBaseline {
  private avg: Record<ExpressionCue, number> = { smile: 0, frown: 0, browTension: 0, browRaise: 0, lipPress: 0 }

  /** Feed one frame's blendshapes; returns the cues it shows. */
  update(shapes: Blendshapes): ExpressionCue[] {
    const levels = cueLevels(shapes)
    const showing: ExpressionCue[] = []
    for (const cue of Object.keys(levels) as ExpressionCue[]) {
      const v = levels[cue]
      if (v >= EXPRESSION_CUES[cue].threshold && v >= this.avg[cue] + BASELINE_MARGIN) showing.push(cue)
      this.avg[cue] += BASELINE_ALPHA * (v - this.avg[cue])
    }
    return showing
  }

  reset() {
    this.avg = { smile: 0, frown: 0, browTension: 0, browRaise: 0, lipPress: 0 }
  }
}

export type MoodState =
  | 'settled'     // nothing notable: the silent baseline
  | 'positive'    // smiling often
  | 'tense'       // furrowed brow or pressed lips
  | 'worried'     // raised inner brows
  | 'low'         // downturned mouth
  | 'tired'       // yawns or long eye closures
  | 'disengaged'  // attention score low
  | 'away'        // face mostly out of view

export interface MoodReading {
  state: MoodState
  /** Short, plain descriptions of what the camera saw, for the notification. */
  cues: string[]
  /** Mean attention score over the window, or null without enough data. */
  attention: number | null
  at: number
}

/** One sample in the mood window. */
export interface MoodSample {
  t: number
  facePresent: boolean
  score: number
  /** null when the model gave no blendshapes for this frame. */
  expressions: ExpressionCue[] | null
  yawnStarted: boolean
  prolongedClosure: boolean
}

/** The window a mood reading looks back over, and the samples it needs. */
export const MOOD_WINDOW_MS = 90_000
const MOOD_MIN_SAMPLES = 30

const CUE_TEXT: Record<ExpressionCue, string> = {
  smile: 'smiling often',
  frown: 'mouth turned down',
  browTension: 'furrowed brow',
  browRaise: 'raised inner brows',
  lipPress: 'lips pressed together',
}

/**
 * Read the trailing window. Order of precedence: out of view, then tiredness,
 * then expressions (tense, worried, low, positive), then low attention.
 * Null with too little data.
 */
export function readMood(samples: MoodSample[], now: number): MoodReading | null {
  const window = samples.filter((s) => s.t >= now - MOOD_WINDOW_MS)
  if (window.length < MOOD_MIN_SAMPLES) return null
  const attention = Math.round(window.reduce((sum, s) => sum + s.score, 0) / window.length)
  const withFace = window.filter((s) => s.facePresent)
  const reading = (state: MoodState, cues: string[]): MoodReading => ({ state, cues, attention, at: now })

  if (withFace.length < window.length * 0.5) {
    return reading('away', [`face in view ${Math.round((withFace.length / window.length) * 100)}% of the last ${MOOD_WINDOW_MS / 60_000} min`])
  }

  const yawns = window.filter((s) => s.yawnStarted).length
  const closures = window.filter((s) => s.prolongedClosure).length
  if (yawns + closures >= 2) {
    const cues = []
    if (yawns) cues.push(`${yawns} yawn${yawns > 1 ? 's' : ''}`)
    if (closures) cues.push(`eyes closed for long stretches ${closures}×`)
    return reading('tired', cues)
  }

  const withShapes = withFace.filter((s) => s.expressions !== null)
  if (withShapes.length >= MOOD_MIN_SAMPLES / 2) {
    const share = (cue: ExpressionCue) => withShapes.filter((s) => s.expressions!.includes(cue)).length / withShapes.length
    const shown = (Object.keys(CUE_TEXT) as ExpressionCue[]).filter((cue) => share(cue) >= CUE_SHARE)
    const cues = shown.map((cue) => CUE_TEXT[cue])
    if (shown.includes('browTension') || shown.includes('lipPress')) return reading('tense', cues)
    if (shown.includes('browRaise')) return reading('worried', cues)
    if (shown.includes('frown')) return reading('low', cues)
    if (shown.includes('smile')) return reading('positive', cues)
  }

  if (attention < ATTENTION_LOW_BELOW) return reading('disengaged', [`attention ${attention}/100`])
  return reading('settled', [])
}

/** Notify at most this often. */
export const MOOD_NOTIFY_GAP_MS = 3 * 60_000
/** A new state must hold for this many consecutive readings before it is shown. */
const MOOD_STABLE_READINGS = 2

/**
 * Decides when a reading is worth a notification: only on a change of state,
 * only once the new state has held for a couple of readings, and at most once
 * every 3 minutes. The session starts from 'settled', so a calm session stays
 * quiet. A change that arrives inside the gap is shown when the gap ends, if
 * it still holds.
 */
export class MoodNotifier {
  private lastNotified: MoodState = 'settled'
  private lastAt = -Infinity
  private candidate: MoodState | null = null
  private candidateCount = 0

  update(reading: MoodReading | null, now: number): MoodReading | null {
    if (!reading) return null
    if (reading.state === this.lastNotified) {
      this.candidate = null
      this.candidateCount = 0
      return null
    }
    if (reading.state !== this.candidate) {
      this.candidate = reading.state
      this.candidateCount = 1
    } else {
      this.candidateCount++
    }
    if (this.candidateCount < MOOD_STABLE_READINGS || now - this.lastAt < MOOD_NOTIFY_GAP_MS) return null
    this.lastNotified = reading.state
    this.lastAt = now
    this.candidate = null
    this.candidateCount = 0
    return reading
  }

  reset() {
    this.lastNotified = 'settled'
    this.lastAt = -Infinity
    this.candidate = null
    this.candidateCount = 0
  }
}
