// On-device neural voice for module speech: Zyphra's ZONOS3-Mini running in the
// browser on WebGPU. Experimental and off by default.
//
// WHY
// staadVoice's Web Speech path can only use voices installed on the device, so
// the accent (and whether Telugu works at all) depends on the user's OS. ZONOS3
// ships real Hindi and Telugu voices and runs locally: no server, no per-minute
// TTS bill, nothing leaves the device.
//
// HOW IT IS WIRED
// - The engine is Zyphra's own build (servers/web of github.com/Zyphra/ZONOS3-Mini),
//   vendored into public/zonos3/ by scripts/build-zonos3-engine.sh. It spawns
//   two Web Workers at import time, so it is imported only in the browser, only
//   after the user opts in, with a native import() webpack must not bundle.
// - Weights (~1 GB on first load: backbone + decoder) stream from Hugging Face
//   at a pinned revision and are kept in Cache Storage by the engine, so later
//   visits load from disk. Never downloaded without an explicit opt-in.
// - staadSpeak() routes a line here only when the user enabled it on this
//   device AND the engine finished loading. Until then, and for any line that
//   fails to generate, the Web Speech path speaks instead, so no line is lost
//   and every onEnd still fires.
//
// LIMITS (read before relying on it)
// - Needs WebGPU (recent Chrome/Edge; Safari/Firefox depend on version and OS).
//   Without it the engine refuses to start and the browser voice is used.
// - It shares the GPU with LiveKit video. Low-end laptops and phones may stutter.
// - There is no Indian-English voice. 'en-IN' uses a British voice by default.
//   The experimental 'hindi-accent' option has the Hindi voice read English.
// - The browser build does no text normalisation, so lines go through
//   staadVoice's normaliseForSpeech() first, as they do for the Web Speech path,
//   and English numbers are spelled out here (it skips English digits).
// - Audio plays on THIS device only. Nothing is published to the LiveKit room.

import { useSyncExternalStore } from 'react'
import { createPcmAssembler } from './pcmChunks'
import { spellNumbersEn } from './numberWords'
import type { VoiceLanguage } from './staadVoice'

/* ---------------------------------------------------------------------------
   Configuration
--------------------------------------------------------------------------- */

/** Hugging Face revision of Zyphra/ZONOS3-Mini whose web/ shards match the
 *  vendored engine. Move it together with ENGINE_COMMIT in
 *  scripts/build-zonos3-engine.sh. */
const HF_REVISION = '2921b8821772b0bd10a04456863d21abf9d2f283'

/** Where the weights load from. Override with NEXT_PUBLIC_ZONOS3_MODELS_URL to
 *  self-host them (e.g. an R2 bucket); that origin then needs a connect-src
 *  entry in next.config.mjs. */
export const ZONOS3_MODELS_BASE = withSlash(
  process.env.NEXT_PUBLIC_ZONOS3_MODELS_URL ||
    `https://huggingface.co/Zyphra/ZONOS3-Mini/resolve/${HF_REVISION}/web/`
)

const ENGINE_URL = '/zonos3/engine.js'
const SAMPLE_RATE = 44_100
const STORAGE_KEY = 'staad.voice.zonos3'
const EN_VOICE_KEY = 'staad.voice.zonos3.en'

function withSlash(u: string): string {
  return u.endsWith('/') ? u : `${u}/`
}

export interface ZonosVoice {
  /** speaker_embedding_id of a ZONOS3 default voice (web/voices/voices.json). */
  id: string
  /** ZONOS3 language code (model/src/zonos3/registries/languages.json). */
  language: string
  label: string
}

export type EnglishVoice = 'british' | 'american' | 'hindi-accent'

export const ENGLISH_VOICES: Record<EnglishVoice, ZonosVoice> = {
  // British first, matching staadVoice's Web Speech ranking (closer to Indian
  // English than American: non-rhotic, "zed").
  british: { id: 'default_b78b28baf5c31a1d', language: 'en_gb', label: 'Imogen, British English' },
  american: { id: 'default_de4d191ca7574982', language: 'en_us', label: 'Savannah, American English' },
  // Experimental: the Hindi speaker reading English text. May carry an Indian
  // accent, may also mispronounce. Listen before using it with a client.
  'hindi-accent': { id: 'default_f76cf78a50cf8496', language: 'en_us', label: 'Ananya reading English (experimental)' },
}

const INDIC_VOICES: Record<Exclude<VoiceLanguage, 'en-IN'>, ZonosVoice> = {
  'hi-IN': { id: 'default_f76cf78a50cf8496', language: 'hi', label: 'Ananya, Hindi' },
  'te-IN': { id: 'default_c3bb44b62cf13a5c', language: 'te', label: 'Sravya, Telugu' },
}

export function zonosVoiceFor(language: VoiceLanguage, english: EnglishVoice): ZonosVoice {
  return language === 'en-IN' ? ENGLISH_VOICES[english] : INDIC_VOICES[language]
}

/* Live translation reads lines in any of the 12 caption languages
   (lib/translationLanguages.ts). ZONOS3 takes every one of them as a language
   code, but ships default speakers only for Hindi and Telugu among them, so
   the other languages borrow one: the Hindi speaker for Indo-Aryan languages,
   the Telugu speaker for the Dravidian ones. Odia is "or" here (Sarvam spells
   it "od-IN"). */
const HINDI_SPEAKER = INDIC_VOICES['hi-IN'].id
const TELUGU_SPEAKER = INDIC_VOICES['te-IN'].id
const TRANSLATION_SPEAKERS: Record<string, string> = {
  hi: HINDI_SPEAKER, mr: HINDI_SPEAKER, bn: HINDI_SPEAKER, gu: HINDI_SPEAKER,
  pa: HINDI_SPEAKER, or: HINDI_SPEAKER, ur: HINDI_SPEAKER,
  te: TELUGU_SPEAKER, ta: TELUGU_SPEAKER, kn: TELUGU_SPEAKER, ml: TELUGU_SPEAKER,
}

/** ZONOS3 voice for a two-letter caption language ('en', 'hi', 'ta', ...), or
 *  null for a language it is not set up to read. */
export function zonosVoiceForCaption(code: string, english: EnglishVoice = state.englishVoice): ZonosVoice | null {
  if (code === 'en') return ENGLISH_VOICES[english]
  const id = TRANSLATION_SPEAKERS[code]
  return id ? { id, language: code, label: code } : null
}

/* ---------------------------------------------------------------------------
   State (a tiny external store, read by React through useZonos3())
--------------------------------------------------------------------------- */

export type Zonos3Status = 'idle' | 'loading' | 'ready' | 'unsupported' | 'error'

/** Model download readout from the engine: bytes in, of total, and how many
 *  came over the network (the rest from Cache Storage). */
export interface Zonos3Progress {
  loaded: number
  total: number
  fetched: number
}

export interface Zonos3State {
  /** The user opted in on this device (persisted). */
  enabled: boolean
  status: Zonos3Status
  progress: Zonos3Progress | null
  error: string | null
  englishVoice: EnglishVoice
}

const SERVER_STATE: Zonos3State = {
  enabled: false,
  status: 'idle',
  progress: null,
  error: null,
  englishVoice: 'british',
}

let state: Zonos3State = SERVER_STATE
const listeners = new Set<() => void>()

function setState(patch: Partial<Zonos3State>) {
  state = { ...state, ...patch }
  for (const l of listeners) l()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getZonos3State(): Zonos3State {
  return state
}

/** Live ZONOS3 state for a component (status, download progress, opt-in). */
export function useZonos3(): Zonos3State {
  return useSyncExternalStore(subscribe, getZonos3State, () => SERVER_STATE)
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch {
    /* private mode / storage full: the choice just won't persist */
  }
}

function isEnglishVoice(v: unknown): v is EnglishVoice {
  return v === 'british' || v === 'american' || v === 'hindi-accent'
}

/* ---------------------------------------------------------------------------
   Engine loading
--------------------------------------------------------------------------- */

interface EngineModule {
  engine: {
    init(progress: (p: Zonos3Progress & { models?: string[] }) => void, opts?: { base?: string; cache?: boolean }): Promise<void>
    onFatal(cb: (message: string) => void): void
  }
  localFetch(input: string, init?: RequestInit): Promise<Response>
}

let engine: EngineModule | null = null
let loadPromise: Promise<boolean> | null = null
let fatalHooked = false

export function hasWebGpu(): boolean {
  return typeof navigator !== 'undefined' && 'gpu' in navigator && !!(navigator as { gpu?: unknown }).gpu
}

/**
 * Load the engine and its weights (~1 GB the first time, then from Cache
 * Storage). Resolves true once it can speak. Safe to call repeatedly.
 * Called by setZonos3Enabled(true); not something modules call.
 */
export function loadZonos3(): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false)
  if (engine && state.status === 'ready') return Promise.resolve(true)
  if (loadPromise) return loadPromise
  if (!hasWebGpu()) {
    setState({ status: 'unsupported', error: 'WebGPU is not available in this browser.' })
    return Promise.resolve(false)
  }

  setState({ status: 'loading', progress: null, error: null })
  loadPromise = (async () => {
    let mod: EngineModule
    try {
      // A native import() of a file in public/: webpack must leave it alone,
      // and TypeScript must not try to resolve it (hence the string variable).
      const url: string = new URL(ENGINE_URL, window.location.origin).href
      mod = (await import(/* webpackIgnore: true */ url)) as EngineModule
    } catch (err) {
      console.warn('[zonos3] engine script failed to load', err)
      setState({
        status: 'error',
        error: 'The ZONOS3 engine files are missing from this build (run frontend/scripts/build-zonos3-engine.sh).',
      })
      loadPromise = null
      return false
    }

    if (!fatalHooked) {
      fatalHooked = true
      mod.engine.onFatal((message) => {
        // The GPU device was lost or the worker died: stop routing lines here.
        console.warn('[zonos3] engine failed', message)
        engine = null
        loadPromise = null
        cancelZonos3()
        setState({ status: 'error', error: message })
      })
    }

    try {
      await mod.engine.init(
        ({ loaded, total, fetched }) => setState({ progress: { loaded, total, fetched } }),
        { base: ZONOS3_MODELS_BASE }
      )
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.warn('[zonos3] engine init failed', err)
      setState({ status: /webgpu|adapter|limit/i.test(message) ? 'unsupported' : 'error', error: message })
      loadPromise = null
      return false
    }

    engine = mod
    setState({ status: 'ready', progress: null, error: null })
    return true
  })()
  return loadPromise
}

/**
 * Turn the on-device voice on or off for this browser. Turning it on starts
 * the download; call it from a click so the AudioContext may start too.
 * Turning it off routes speech back to the browser voice at once (the loaded
 * engine stays in memory until the page is closed).
 */
export function setZonos3Enabled(on: boolean): void {
  if (typeof window === 'undefined') return
  writeStorage(STORAGE_KEY, on ? '1' : null)
  setState({ enabled: on })
  if (on) {
    primeAudio()
    void loadZonos3()
  } else {
    cancelZonos3()
  }
}

export function setZonos3EnglishVoice(voice: EnglishVoice): void {
  if (typeof window === 'undefined') return
  writeStorage(EN_VOICE_KEY, voice)
  setState({ englishVoice: voice })
}

/** True when staadSpeak() should send lines here. */
export function isZonos3Active(): boolean {
  return state.enabled && state.status === 'ready' && engine !== null
}

/* Restore the opt-in on page load. A device that opted in before has the
   weights in Cache Storage, so this is a disk read, not a download. Deferred so
   it does not compete with the page's own startup. */
if (typeof window !== 'undefined') {
  const englishVoice = readStorage(EN_VOICE_KEY)
  state = {
    ...state,
    enabled: readStorage(STORAGE_KEY) === '1',
    englishVoice: isEnglishVoice(englishVoice) ? englishVoice : 'british',
  }
  if (state.enabled) {
    const start = () => void loadZonos3()
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }
    if (w.requestIdleCallback) w.requestIdleCallback(start, { timeout: 5000 })
    else setTimeout(start, 2000)
  }
}

/* ---------------------------------------------------------------------------
   Playback
--------------------------------------------------------------------------- */

let audioCtx: AudioContext | null = null
/** When the next scheduled chunk should start, in AudioContext time. */
let cursor = 0
const sources = new Set<AudioBufferSourceNode>()

function getAudio(): AudioContext {
  if (!audioCtx) audioCtx = new AudioContext()
  // Created or resumed outside a click it may stay suspended; any earlier user
  // interaction with the page (joining the session) is enough for resume().
  if (audioCtx.state === 'suspended') void audioCtx.resume()
  return audioCtx
}

/** Create/resume the AudioContext inside a user gesture. */
export function primeAudio(): void {
  if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return
  getAudio()
}

function schedule(pcm: Float32Array<ArrayBuffer>): AudioBufferSourceNode {
  const ctx = getAudio()
  const buffer = ctx.createBuffer(1, pcm.length, SAMPLE_RATE)
  buffer.copyToChannel(pcm, 0)
  const src = ctx.createBufferSource()
  src.buffer = buffer
  src.connect(ctx.destination)
  // Small lead so the first chunk is not clipped; a chunk that arrives late
  // (generation slower than real time) starts now, leaving a gap, not overlap.
  const startAt = Math.max(cursor, ctx.currentTime + 0.05)
  src.start(startAt)
  cursor = startAt + buffer.duration
  sources.add(src)
  src.onended = () => sources.delete(src)
  return src
}

/* ---------------------------------------------------------------------------
   Line queue
--------------------------------------------------------------------------- */

export interface Zonos3Line {
  /** Already normalised by staadVoice. */
  text: string
  /** Module speech: one of staadVoice's languages. */
  language?: VoiceLanguage
  /** Or an explicit voice (live translation, zonosVoiceForCaption). Wins over `language`. */
  voice?: ZonosVoice
  /** Fired once: finished, failed after audio started, or cancelled. */
  onEnd?: () => void
  /** Speak this line another way (the Web Speech path) when generation fails
   *  before any audio played. That path then owns onEnd. */
  fallback: () => void
}

interface QueuedLine extends Zonos3Line {
  ended: boolean
}

const queue: QueuedLine[] = []
/** Lines whose onEnd has not fired: queued, generating or still playing. */
const unfinished = new Set<QueuedLine>()
let pumping = false
/** Bumped by cancel; a line started under an older value stops quietly. */
let epoch = 0
let currentAbort: AbortController | null = null

/** Hand a line to the Web Speech path once the audio already scheduled here has
 *  played, so the browser voice does not talk over the previous line. */
function fallBack(line: QueuedLine) {
  unfinished.delete(line)
  line.ended = true
  const wait = audioCtx ? Math.max(0, (cursor - audioCtx.currentTime) * 1000) : 0
  const myEpoch = epoch
  setTimeout(() => {
    if (myEpoch === epoch) line.fallback()
    else line.onEnd?.() // cancelled while waiting: report it ended, say nothing
  }, wait)
}

function finish(line: QueuedLine) {
  if (line.ended) return
  line.ended = true
  unfinished.delete(line)
  line.onEnd?.()
}

/**
 * Queue a line. Like staadSpeak, it does not interrupt what is playing: lines
 * play in order, and the next one is generated while the previous one plays.
 */
export function speakZonos3(line: Zonos3Line): void {
  const queued: QueuedLine = { ...line, ended: false }
  if (!isZonos3Active()) {
    line.fallback()
    return
  }
  queue.push(queued)
  unfinished.add(queued)
  void pump()
}

async function pump() {
  if (pumping) return
  pumping = true
  try {
    while (queue.length) {
      const line = queue.shift() as QueuedLine
      await generate(line)
    }
  } finally {
    pumping = false
  }
}

/** Generate one line and schedule its audio. Resolves when generation ends
 *  (playback may continue); the line's onEnd fires when its last chunk ends. */
async function generate(line: QueuedLine): Promise<void> {
  const myEpoch = epoch
  const mod = engine
  if (!mod) {
    fallBack(line)
    return
  }

  const voice = line.voice ?? zonosVoiceFor(line.language ?? 'en-IN', state.englishVoice)
  const abort = new AbortController()
  currentAbort = abort
  let last: AudioBufferSourceNode | null = null

  try {
    const res = await mod.localFetch('/v2/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        // English digits are skipped by this build: spell them out (numberWords.ts).
        text: voice.language.startsWith('en') ? spellNumbersEn(line.text) : line.text,
        language: voice.language,
        speaker_embedding_id: voice.id,
        stream: true,
        format: 'pcm',
      }),
      signal: abort.signal,
    })
    if (!res.ok || !res.body) {
      throw new Error(`generate ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`)
    }

    const reader = res.body.getReader()
    const assembler = createPcmAssembler()
    for (;;) {
      const { done, value } = await reader.read()
      if (myEpoch !== epoch) return // cancelled; cancel already fired onEnd
      if (done) break
      const pcm = assembler.push(value)
      if (pcm.length) last = schedule(pcm)
    }
  } catch (err) {
    if (myEpoch !== epoch) return // the abort from cancelZonos3()
    console.warn('[zonos3] line failed, using the browser voice', err)
    if (!last) {
      // Nothing was heard: hand the whole line to the Web Speech path.
      fallBack(line)
      return
    }
    // Part of it played; end it where it stopped rather than repeat it.
  } finally {
    if (currentAbort === abort) currentAbort = null
  }

  if (!last) {
    finish(line) // empty audio
    return
  }
  const tail = last
  tail.onended = () => {
    sources.delete(tail)
    finish(line)
  }
}

/** Stop everything this engine is playing or about to play. Fires the onEnd of
 *  every line it held, matching what speechSynthesis.cancel() does. */
export function cancelZonos3(): void {
  epoch++
  queue.length = 0
  currentAbort?.abort()
  currentAbort = null
  for (const src of sources) {
    src.onended = null
    try {
      src.stop()
    } catch {
      /* never started */
    }
  }
  sources.clear()
  cursor = 0
  // Fired after this call returns, as speechSynthesis.cancel() delivers its
  // end/error events: a module that chains its next line from onEnd must not
  // start speaking in the middle of staadCancel().
  const cut = [...unfinished]
  unfinished.clear()
  for (const line of cut) line.ended = true
  if (cut.length) setTimeout(() => cut.forEach((line) => line.onEnd?.()), 0)
}
