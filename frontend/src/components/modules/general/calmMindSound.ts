/* ---------------------------------------------------------------------------
   Background sound for Calm Mind, one per place. Everything is synthesised
   with the Web Audio API (filtered noise and short oscillator chirps), so no
   audio files are needed:

     river   flowing water: a low rush with a babbling top
     sky     wind rising and falling, a far-off bird now and then
     ocean   waves rolling in and drawing back, with foam on each crest
     meadow  a light breeze and birdsong
     mountains  high wind sweeping over the ridges, a rare far-off bird
     lake    water lapping softly at the shore, evening birds
     forest  wind in the pines, rustling leaves and lots of birds

   Each browser plays its own copy (it is not synced); the on/off choice is
   remembered per browser. Kept quiet so the spoken guidance stays clear.
--------------------------------------------------------------------------- */

export type AmbienceScene = 'river' | 'sky' | 'ocean' | 'meadow' | 'mountains' | 'lake' | 'forest'

const MASTER_VOLUME = 0.2
/* Voice focus: the background drops to this share of its level so the people
   speaking (and the spoken guidance) are clearly on top. */
const VOICE_FOCUS_LEVEL = 0.25
const FOCUS_RAMP_S = 0.25
const FADE_IN_S = 1.6
const FADE_OUT_S = 0.9
const SOUND_KEY = 'staad-calm-mind-sound'

export function readSoundOn(): boolean {
  try {
    return localStorage.getItem(SOUND_KEY) !== 'off'
  } catch {
    return true
  }
}

export function saveSoundOn(on: boolean) {
  try {
    localStorage.setItem(SOUND_KEY, on ? 'on' : 'off')
  } catch {}
}

type Stopper = () => void

export function noiseBuffer(ctx: AudioContext, kind: 'brown' | 'pink', seconds = 4): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds)
  const buf = ctx.createBuffer(2, len, ctx.sampleRate)
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch)
    if (kind === 'brown') {
      let last = 0
      for (let i = 0; i < len; i++) {
        last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02
        d[i] = last * 3.5
      }
    } else {
      // Paul Kellet's pink-noise filter
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1
        b0 = 0.99886 * b0 + w * 0.0555179
        b1 = 0.99332 * b1 + w * 0.0750759
        b2 = 0.969 * b2 + w * 0.153852
        b3 = 0.8665 * b3 + w * 0.3104856
        b4 = 0.55 * b4 + w * 0.5329522
        b5 = -0.7616 * b5 - w * 0.016898
        d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11
        b6 = w * 0.115926
      }
    }
  }
  return buf
}

/** Builds one place's sound into `out`; returns a function that stops it. */
type Builder = (ctx: AudioContext, out: AudioNode, noise: { brown: AudioBuffer; pink: AudioBuffer }) => Stopper

function loop(ctx: AudioContext, buffer: AudioBuffer): AudioBufferSourceNode {
  const s = ctx.createBufferSource()
  s.buffer = buffer
  s.loop = true
  // Start each loop at a different point so layers don't line up.
  s.start(0, Math.random() * buffer.duration)
  return s
}

function lfo(ctx: AudioContext, rate: number, depth: number, target: AudioParam): OscillatorNode {
  const o = ctx.createOscillator()
  o.frequency.value = rate
  const g = ctx.createGain()
  g.gain.value = depth
  o.connect(g).connect(target)
  o.start()
  return o
}

function filter(ctx: AudioContext, type: BiquadFilterType, freq: number, q = 0.7): BiquadFilterNode {
  const f = ctx.createBiquadFilter()
  f.type = type
  f.frequency.value = freq
  f.Q.value = q
  return f
}

function gain(ctx: AudioContext, value: number): GainNode {
  const g = ctx.createGain()
  g.gain.value = value
  return g
}

const rand = (a: number, b: number) => a + Math.random() * (b - a)

/** A short bird phrase: two to four quick chirps, panned somewhere in the field. */
function birdPhrase(ctx: AudioContext, out: AudioNode, volume: number) {
  const pan = ctx.createStereoPanner()
  pan.pan.value = rand(-0.7, 0.7)
  pan.connect(out)
  const base = rand(2400, 4200)
  let t = ctx.currentTime + 0.02
  const notes = 2 + Math.floor(Math.random() * 3)
  for (let n = 0; n < notes; n++) {
    const dur = rand(0.06, 0.14)
    const o = ctx.createOscillator()
    o.type = 'sine'
    const f0 = base * rand(0.9, 1.15)
    o.frequency.setValueAtTime(f0, t)
    o.frequency.exponentialRampToValueAtTime(f0 * rand(0.7, 1.4), t + dur)
    const g = ctx.createGain()
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(volume, t + 0.012)
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
    o.connect(g).connect(pan)
    o.start(t)
    o.stop(t + dur + 0.02)
    t += dur + rand(0.03, 0.1)
  }
  setTimeout(() => pan.disconnect(), (t - ctx.currentTime + 0.2) * 1000)
}

/** Calls `fn` at random intervals until the returned stopper runs. */
function every(minS: number, maxS: number, fn: () => void): Stopper {
  let timer: ReturnType<typeof setTimeout>
  let live = true
  const next = () => {
    timer = setTimeout(() => {
      if (!live) return
      fn()
      next()
    }, rand(minS, maxS) * 1000)
  }
  next()
  return () => {
    live = false
    clearTimeout(timer)
  }
}

/** Exported for the offline render check; use CalmAmbience in the app. */
export const BUILDERS: Record<AmbienceScene, Builder> = {
  river: (ctx, out, noise) => {
    // Low rush of the current, its colour drifting slowly.
    const rush = loop(ctx, noise.brown)
    const bp = filter(ctx, 'bandpass', 650, 0.55)
    rush.connect(bp).connect(gain(ctx, 0.9)).connect(out)
    const l1 = lfo(ctx, 0.13, 180, bp.frequency)
    // Babbling top: brighter noise whose level flickers.
    const babble = loop(ctx, noise.pink)
    const hb = filter(ctx, 'bandpass', 2600, 1.4)
    const bg = gain(ctx, 0.16)
    babble.connect(hb).connect(bg).connect(out)
    const l2 = lfo(ctx, 0.37, 0.09, bg.gain)
    const l3 = lfo(ctx, 0.21, 600, hb.frequency)
    return () => [rush, babble, l1, l2, l3].forEach((n) => n.stop())
  },
  sky: (ctx, out, noise) => {
    // Wind: soft noise through a filter that opens and closes like gusts.
    const wind = loop(ctx, noise.pink)
    const lp = filter(ctx, 'lowpass', 650, 1.2)
    const wg = gain(ctx, 0.55)
    wind.connect(lp).connect(wg).connect(out)
    const l1 = lfo(ctx, 0.06, 380, lp.frequency)
    const l2 = lfo(ctx, 0.09, 0.28, wg.gain)
    const birds = every(7, 15, () => birdPhrase(ctx, out, 0.035))
    return () => {
      birds()
      ;[wind, l1, l2].forEach((n) => n.stop())
    }
  },
  ocean: (ctx, out, noise) => {
    // Swell: deep noise whose level rises and falls with each wave.
    const sea = loop(ctx, noise.brown)
    const lp = filter(ctx, 'lowpass', 750, 0.6)
    const swell = gain(ctx, 0.3)
    sea.connect(lp).connect(swell).connect(out)
    // Foam: a hiss that peaks just after each crest.
    const foam = loop(ctx, noise.pink)
    const hp = filter(ctx, 'highpass', 1800, 0.5)
    const fg = gain(ctx, 0.02)
    foam.connect(hp).connect(fg).connect(out)
    const wave = () => {
      const t = ctx.currentTime
      const rise = rand(2.2, 3.2)
      const peak = rand(0.85, 1.15)
      swell.gain.cancelScheduledValues(t)
      swell.gain.setTargetAtTime(peak, t, rise / 3)
      swell.gain.setTargetAtTime(0.25, t + rise, 1.6)
      fg.gain.cancelScheduledValues(t)
      fg.gain.setTargetAtTime(0.14 * peak, t + rise * 0.8, 0.4)
      fg.gain.setTargetAtTime(0.02, t + rise + 0.6, 1.2)
    }
    wave()
    const waves = every(6.5, 9.5, wave)
    return () => {
      waves()
      ;[sea, foam].forEach((n) => n.stop())
    }
  },
  meadow: (ctx, out, noise) => {
    const breeze = loop(ctx, noise.pink)
    const lp = filter(ctx, 'lowpass', 480, 0.9)
    const bg = gain(ctx, 0.22)
    breeze.connect(lp).connect(bg).connect(out)
    const l1 = lfo(ctx, 0.08, 0.1, bg.gain)
    const birds = every(1.6, 4.5, () => birdPhrase(ctx, out, rand(0.04, 0.075)))
    return () => {
      birds()
      ;[breeze, l1].forEach((n) => n.stop())
    }
  },
  mountains: (ctx, out, noise) => {
    // Broad, deep wind with slow surges...
    const wind = loop(ctx, noise.pink)
    const lp = filter(ctx, 'lowpass', 420, 0.8)
    const wg = gain(ctx, 0.7)
    wind.connect(lp).connect(wg).connect(out)
    const l1 = lfo(ctx, 0.045, 240, lp.frequency)
    const l2 = lfo(ctx, 0.07, 0.32, wg.gain)
    // ...and a thin whistle over the ridges that comes and goes.
    const whistle = loop(ctx, noise.pink)
    const bp = filter(ctx, 'bandpass', 1350, 7)
    const hg = gain(ctx, 0.05)
    whistle.connect(bp).connect(hg).connect(out)
    const l3 = lfo(ctx, 0.11, 0.045, hg.gain)
    const l4 = lfo(ctx, 0.05, 220, bp.frequency)
    const birds = every(14, 28, () => birdPhrase(ctx, out, 0.018))
    return () => {
      birds()
      ;[wind, whistle, l1, l2, l3, l4].forEach((n) => n.stop())
    }
  },
  lake: (ctx, out, noise) => {
    // Small waves lapping at the shore: a soft low wash that pulses gently.
    const wash = loop(ctx, noise.brown)
    const lp = filter(ctx, 'lowpass', 520, 0.7)
    const wg = gain(ctx, 0.32)
    wash.connect(lp).connect(wg).connect(out)
    const l1 = lfo(ctx, 0.42, 0.12, wg.gain)
    const l2 = lfo(ctx, 0.09, 120, lp.frequency)
    // A faint trickle where the water meets the stones.
    const trickle = loop(ctx, noise.pink)
    const hb = filter(ctx, 'bandpass', 3200, 1.6)
    const tg = gain(ctx, 0.04)
    trickle.connect(hb).connect(tg).connect(out)
    const l3 = lfo(ctx, 0.31, 0.025, tg.gain)
    const birds = every(5, 12, () => birdPhrase(ctx, out, rand(0.02, 0.04)))
    return () => {
      birds()
      ;[wash, trickle, l1, l2, l3].forEach((n) => n.stop())
    }
  },
  forest: (ctx, out, noise) => {
    // Wind through the pines: a soft, slow, breathing hush.
    const pines = loop(ctx, noise.pink)
    const bp = filter(ctx, 'lowpass', 700, 0.8)
    const sg = gain(ctx, 0.3)
    pines.connect(bp).connect(sg).connect(out)
    const l1 = lfo(ctx, 0.06, 0.12, sg.gain)
    const l2 = lfo(ctx, 0.04, 260, bp.frequency)
    // Leaves rustling high in the canopy.
    const leaves = loop(ctx, noise.pink)
    const hp = filter(ctx, 'highpass', 3800, 0.6)
    const lg = gain(ctx, 0.05)
    leaves.connect(hp).connect(lg).connect(out)
    const l3 = lfo(ctx, 0.07, 0.04, lg.gain)
    const birds = every(1.4, 4, () => birdPhrase(ctx, out, rand(0.03, 0.065)))
    return () => {
      birds()
      ;[pines, leaves, l1, l2, l3].forEach((n) => n.stop())
    }
  },
}

export class CalmAmbience {
  private ctx: AudioContext | null = null
  private master: GainNode | null = null
  private noise: { brown: AudioBuffer; pink: AudioBuffer } | null = null
  private current: { scene: AmbienceScene; bus: GainNode; stop: Stopper } | null = null
  private wanted: AmbienceScene | null = null
  private on = true
  private voiceFocus = false
  private unlock = () => {
    void this.ctx?.resume()
  }

  /** Plays `scene` (cross-fading from the previous one), or nothing for null. */
  play(scene: AmbienceScene | null) {
    this.wanted = scene
    this.sync()
  }

  setOn(on: boolean) {
    this.on = on
    this.sync()
  }

  /** Voice focus on: background much quieter, so voices stand out. */
  setVoiceFocus(on: boolean) {
    this.voiceFocus = on
    if (!this.ctx || !this.master) return
    const t = this.ctx.currentTime
    this.master.gain.cancelScheduledValues(t)
    this.master.gain.setTargetAtTime(this.level(), t, FOCUS_RAMP_S)
  }

  private level() {
    return MASTER_VOLUME * (this.voiceFocus ? VOICE_FOCUS_LEVEL : 1)
  }

  dispose() {
    this.wanted = null
    this.stopCurrent(0.2)
    window.removeEventListener('pointerdown', this.unlock)
    window.removeEventListener('keydown', this.unlock)
    const ctx = this.ctx
    this.ctx = null
    if (ctx) setTimeout(() => void ctx.close().catch(() => {}), 400)
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return null
    this.ctx = new Ctx()
    this.master = this.ctx.createGain()
    this.master.gain.value = this.level()
    this.master.connect(this.ctx.destination)
    this.noise = { brown: noiseBuffer(this.ctx, 'brown'), pink: noiseBuffer(this.ctx, 'pink') }
    // Browsers start audio suspended until the page is clicked or a key is
    // pressed; resume on the next one if it isn't running yet.
    window.addEventListener('pointerdown', this.unlock)
    window.addEventListener('keydown', this.unlock)
    return this.ctx
  }

  private sync() {
    const target = this.on ? this.wanted : null
    if (this.current?.scene === target) return
    this.stopCurrent(FADE_OUT_S)
    if (!target) return
    const ctx = this.ensureContext()
    if (!ctx || !this.master || !this.noise) return
    void ctx.resume().catch(() => {})
    const bus = ctx.createGain()
    bus.gain.setValueAtTime(0.0001, ctx.currentTime)
    bus.gain.exponentialRampToValueAtTime(1, ctx.currentTime + FADE_IN_S)
    bus.connect(this.master)
    const stop = BUILDERS[target](ctx, bus, this.noise)
    this.current = { scene: target, bus, stop }
  }

  private stopCurrent(fadeS: number) {
    const cur = this.current
    this.current = null
    if (!cur || !this.ctx) return
    const t = this.ctx.currentTime
    cur.bus.gain.cancelScheduledValues(t)
    cur.bus.gain.setValueAtTime(Math.max(cur.bus.gain.value, 0.0001), t)
    cur.bus.gain.exponentialRampToValueAtTime(0.0001, t + fadeS)
    setTimeout(() => {
      try {
        cur.stop()
      } catch {}
      cur.bus.disconnect()
    }, fadeS * 1000 + 60)
  }
}
