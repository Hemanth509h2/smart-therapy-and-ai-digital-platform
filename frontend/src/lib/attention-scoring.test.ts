import { describe, expect, it } from 'vitest'
import {
  BehaviourTracker,
  ExpressionBaseline,
  MoodNotifier,
  MOOD_NOTIFY_GAP_MS,
  extractFrameSignals,
  frameAttentionScore,
  isForwardFacing,
  readMood,
  summariseAttention,
  type BehaviourSample,
  type ExpressionCue,
  type FrameSignals,
  type MoodReading,
  type MoodSample,
} from './attention-scoring'

const FACE: FrameSignals = { facePresent: true, headForward: true, gazeCentred: true, eyesClosed: false, mouthOpen: 0.1 }
const NO_FACE: FrameSignals = { facePresent: false, headForward: null, gazeCentred: null, eyesClosed: null, mouthOpen: null }

/** Column-major 4x4 rotation about the vertical axis (a head turned sideways). */
function yawMatrix(deg: number): number[] {
  const r = (deg * Math.PI) / 180
  const c = Math.cos(r)
  const s = Math.sin(r)
  return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]
}

function behaviour(n: number, over: (i: number) => Partial<BehaviourSample> = () => ({})): BehaviourSample[] {
  return Array.from({ length: n }, (_, i) => ({
    t: i * 1500, score: 80, signals: FACE, prolongedClosure: false, yawnStarted: false, ...over(i),
  }))
}

function mood(n: number, over: (i: number) => Partial<MoodSample> = () => ({})): MoodSample[] {
  return Array.from({ length: n }, (_, i) => ({
    t: i * 1500, facePresent: true, score: 80, expressions: [], yawnStarted: false, prolongedClosure: false, ...over(i),
  }))
}

const at = (samples: { t: number }[]) => samples[samples.length - 1].t

describe('head pose and per-frame score', () => {
  it('reads an upright head as forward and a 45 degree turn as not', () => {
    expect(isForwardFacing(yawMatrix(0))).toBe(true)
    expect(isForwardFacing(yawMatrix(15))).toBe(true)
    expect(isForwardFacing(yawMatrix(45))).toBe(false)
  })

  it('scores no face as 0, never as missing', () => {
    expect(extractFrameSignals(undefined, undefined)).toEqual(NO_FACE)
    expect(frameAttentionScore(NO_FACE, false)).toBe(0)
  })

  it('scores a fully attentive frame 100 and drops points per lost signal', () => {
    expect(frameAttentionScore(FACE, false)).toBe(100)
    expect(frameAttentionScore({ ...FACE, headForward: false }, false)).toBe(75)
    expect(frameAttentionScore(FACE, true)).toBe(95)
  })

  it('rescales the weights when a signal could not be measured', () => {
    // No iris landmarks: gaze neither earns nor costs; 75 of 75 possible.
    expect(frameAttentionScore({ ...FACE, gazeCentred: null }, false)).toBe(100)
    // 50 of 75 possible.
    expect(frameAttentionScore({ ...FACE, gazeCentred: null, headForward: false }, false)).toBe(67)
  })
})

describe('BehaviourTracker', () => {
  it('counts a prolonged eye closure once, on the sample that reaches 2s', () => {
    const tracker = new BehaviourTracker()
    const closed = { ...FACE, eyesClosed: true }
    const hits = [0, 1500, 3000, 4500].map((t) => tracker.update(closed, t).prolongedClosure)
    expect(hits).toEqual([false, false, true, false])
    // Eyes open, then a new closure is a new episode.
    tracker.update(FACE, 6000)
    const again = [7500, 9000, 10500].map((t) => tracker.update(closed, t).prolongedClosure)
    expect(again).toEqual([false, false, true])
  })

  it('starts a yawn after the mouth holds wide for 1s, once until it closes', () => {
    const tracker = new BehaviourTracker()
    const mouth = (m: number) => ({ ...FACE, mouthOpen: m })
    const steps = [
      [0, 0.7], [1500, 0.7], [3000, 0.5], [4500, 0.3], [6000, 0.7], [7500, 0.7],
    ].map(([t, m]) => tracker.update(mouth(m), t))
    expect(steps.map((s) => s.yawnStarted)).toEqual([false, true, false, false, false, true])
    // 0.5 is between the close and open thresholds: still the same yawn.
    expect(steps.map((s) => s.yawning)).toEqual([false, true, true, false, false, true])
  })

  it('forgets everything on reset', () => {
    const tracker = new BehaviourTracker()
    const closed = { ...FACE, eyesClosed: true }
    tracker.update(closed, 0)
    tracker.reset()
    expect(tracker.update(closed, 2500).prolongedClosure).toBe(false)
  })
})

describe('summariseAttention', () => {
  it('returns null below 20 samples rather than a made-up score', () => {
    const samples = behaviour(19)
    expect(summariseAttention(samples, at(samples), 5)).toBeNull()
  })

  it('ignores samples older than the window', () => {
    const samples = behaviour(30)
    // A 0.5 minute window from the last sample holds 21 samples (0-30s).
    const summary = summariseAttention(samples, at(samples), 0.5)
    expect(summary?.samples).toBe(21)
    expect(summariseAttention(samples, at(samples), 0.25)).toBeNull()
  })

  it('reports a falling trend when the second half is lower', () => {
    const samples = behaviour(20, (i) => ({ score: i < 10 ? 90 : 30 }))
    const summary = summariseAttention(samples, at(samples), 5)!
    expect(summary.meanScore).toBe(60)
    expect(summary.band).toBe('moderate')
    expect(summary.trend).toBe('falling')
    expect(summary.coveredSeconds).toBe(29)
  })

  it('counts only centred-to-away gaze changes as look-aways', () => {
    const gaze = [true, false, false, true, false, null, false, true, true, false]
    const samples = behaviour(20, (i) => ({ signals: { ...FACE, gazeCentred: i < gaze.length ? gaze[i] : true } }))
    const summary = summariseAttention(samples, at(samples), 5)!
    // true->false at 1, true->false at 4 (the null between 4 and 6 is skipped),
    // true->false at 9.
    expect(summary.lookAwayEpisodes).toBe(3)
  })

  it('measures head and gaze only over samples with a face', () => {
    const samples = behaviour(20, (i) => (i < 10 ? { signals: NO_FACE, score: 0 } : {}))
    const summary = summariseAttention(samples, at(samples), 5)!
    expect(summary.facePresentPct).toBe(50)
    expect(summary.headForwardPct).toBe(100)
    expect(summary.gazeCentredPct).toBe(100)
    expect(summary.trend).toBe('rising')
  })

  it('counts closures and yawns', () => {
    const samples = behaviour(20, (i) => ({ prolongedClosure: i === 3, yawnStarted: i === 5 || i === 12 }))
    const summary = summariseAttention(samples, at(samples), 5)!
    expect(summary.prolongedEyeClosures).toBe(1)
    expect(summary.yawns).toBe(2)
  })
})

describe('ExpressionBaseline', () => {
  it('shows a cue that beats its threshold and the running average', () => {
    const baseline = new ExpressionBaseline()
    expect(baseline.update({ mouthSmileLeft: 0.8, mouthSmileRight: 0.8 })).toEqual(['smile'])
    expect(baseline.update({ mouthSmileLeft: 0.2, mouthSmileRight: 0.2 })).toEqual([])
  })

  it('stops showing a cue that is the client’s resting face', () => {
    const baseline = new ExpressionBaseline()
    let last: ExpressionCue[] = []
    for (let i = 0; i < 1000; i++) last = baseline.update({ browInnerUp: 0.6 })
    expect(last).toEqual([])
    baseline.reset()
    expect(baseline.update({ browInnerUp: 0.6 })).toEqual(['browRaise'])
  })
})

describe('readMood', () => {
  it('needs 30 samples', () => {
    const samples = mood(29)
    expect(readMood(samples, at(samples))).toBeNull()
  })

  it('reads away when the face is in view under half the time', () => {
    const samples = mood(30, (i) => ({ facePresent: i < 10, score: i < 10 ? 80 : 0 }))
    expect(readMood(samples, at(samples))?.state).toBe('away')
  })

  it('puts tiredness ahead of expressions', () => {
    const samples = mood(30, (i) => ({ expressions: ['smile'], yawnStarted: i === 4, prolongedClosure: i === 20 }))
    const reading = readMood(samples, at(samples))!
    expect(reading.state).toBe('tired')
    expect(reading.cues).toEqual(['1 yawn', 'eyes closed for long stretches 1×'])
  })

  it('puts tension ahead of a smile, and reads a smile alone as positive', () => {
    const tense = mood(30, () => ({ expressions: ['smile', 'browTension'] }))
    expect(readMood(tense, at(tense))?.state).toBe('tense')
    const happy = mood(30, () => ({ expressions: ['smile'] }))
    expect(readMood(happy, at(happy))).toMatchObject({ state: 'positive', cues: ['smiling often'], attention: 80 })
  })

  it('needs a cue in at least 35% of face samples', () => {
    const rare = mood(30, (i) => ({ expressions: i < 9 ? ['frown'] : [] }))
    expect(readMood(rare, at(rare))?.state).toBe('settled')
    const often = mood(30, (i) => ({ expressions: i < 11 ? ['frown'] : [] }))
    expect(readMood(often, at(often))?.state).toBe('low')
  })

  it('falls back to low attention, then to settled', () => {
    const drifting = mood(30, () => ({ expressions: null, score: 20 }))
    expect(readMood(drifting, at(drifting))).toMatchObject({ state: 'disengaged', attention: 20 })
    const calm = mood(30, () => ({ expressions: null }))
    expect(readMood(calm, at(calm))?.state).toBe('settled')
  })
})

describe('MoodNotifier', () => {
  const reading = (state: MoodReading['state'], t: number): MoodReading => ({ state, cues: [], attention: 70, at: t })

  it('stays quiet through a settled session', () => {
    const n = new MoodNotifier()
    for (let t = 0; t < 600_000; t += 15_000) expect(n.update(reading('settled', t), t)).toBeNull()
    expect(n.update(null, 600_000)).toBeNull()
  })

  it('alerts on the second reading of a new state, not the first', () => {
    const n = new MoodNotifier()
    expect(n.update(reading('tense', 0), 0)).toBeNull()
    expect(n.update(reading('tense', 15_000), 15_000)?.state).toBe('tense')
    expect(n.update(reading('tense', 30_000), 30_000)).toBeNull()
  })

  it('drops a change that does not hold', () => {
    const n = new MoodNotifier()
    n.update(reading('tense', 0), 0)
    expect(n.update(reading('worried', 15_000), 15_000)).toBeNull()
    expect(n.update(reading('settled', 30_000), 30_000)).toBeNull()
    expect(n.update(reading('tense', 45_000), 45_000)).toBeNull()
  })

  it('holds a change back until the gap ends, then shows it if it still holds', () => {
    const n = new MoodNotifier()
    n.update(reading('tense', 0), 0)
    n.update(reading('tense', 15_000), 15_000)
    let t = 30_000
    for (; t < 15_000 + MOOD_NOTIFY_GAP_MS; t += 15_000) expect(n.update(reading('positive', t), t)).toBeNull()
    expect(n.update(reading('positive', t), t)?.state).toBe('positive')
  })

  it('starts from settled again after reset', () => {
    const n = new MoodNotifier()
    n.update(reading('tense', 0), 0)
    n.update(reading('tense', 15_000), 15_000)
    n.reset()
    expect(n.update(reading('settled', 30_000), 30_000)).toBeNull()
    n.update(reading('tense', 45_000), 45_000)
    expect(n.update(reading('tense', 60_000), 60_000)?.state).toBe('tense')
  })
})
