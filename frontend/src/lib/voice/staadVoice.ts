// The single entry point for every spoken line in Staad's therapy modules.
//
// WHY THIS EXISTS
// Before this utility, eight modules each called speechSynthesis directly and
// NONE of them set `lang` or `voice` on the utterance. Every module therefore
// inherited whatever voice the browser happened to default to, which is why the
// accent sounded arbitrary and inconsistent between modules. (The audible
// difference between modules came from their differing rate/pitch values —
// 0.85 to 1.1 — not from any accent choice, because no accent was ever chosen.)
//
// IMPORTANT LIMITATION, READ BEFORE TRUSTING THIS
// The Web Speech API can only use voices already installed on the user's
// OS/browser. Staad cannot install an Indian English voice on someone's device.
// This utility asks for the best available match and warns loudly when it has to
// settle for something else, so a wrong accent is visible rather than silent. It
// cannot guarantee an Indian accent everywhere. Delivering that reliably needs a
// cloud TTS provider that returns audio we control.
//
// PRONUNCIATION
// Every line passes through normaliseForSpeech() before it reaches the engine.
// Browser voices read raw UI text badly: a lone "a" becomes the article "uh",
// "*" and "/" are read as "asterisk"/"slash" (or skipped), emoji are read out by
// name or produce a garbled pause, ALL-CAPS words are spelled as acronyms, and
// hyphens/ellipses produce odd stops. The normaliser rewrites those into what a
// person would actually say, so modules can keep passing their display strings.
// It also routes a line to the voice that matches its script (an English-only
// line in a Hindi session is read by the English voice, not a Hindi one), and,
// when no Telugu voice is installed, transliterates Telugu script to Devanagari
// for the Hindi fallback voice — which otherwise cannot read it at all.
//
// ON-DEVICE NEURAL VOICE (EXPERIMENTAL)
// When the user has opted in on this device and ZONOS3-Mini has loaded
// (see ./zonos3.ts), staadSpeak() sends the normalised line there instead of to
// speechSynthesis: real Hindi and Telugu voices, generated locally on WebGPU.
// Any line ZONOS3 cannot produce falls back to the Web Speech path below, and
// staadCancel() stops both, so modules need no changes.

import { cancelZonos3, isZonos3Active, speakZonos3 } from './zonos3'

export type VoiceLanguage = 'en-IN' | 'hi-IN' | 'te-IN'
type SpeechType = 'instruction' | 'praise' | 'feedback'

interface SpeakOptions {
  text: string
  language: VoiceLanguage
  type: SpeechType
  /**
   * Fired once when this line stops being spoken — whether it finished, errored
   * or was cut short by staadCancel(). Lets a module chain utterances to the
   * real speech duration instead of guessing with a timer. Never fires if the
   * browser has no speech support, so callers still need their own fallback.
   */
  onEnd?: () => void
}

/** Shared praise bank so every module uses the same encouraging language. */
export const PRAISE_PHRASES: Record<VoiceLanguage, string[]> = {
  'en-IN': ['Very good!', 'Amazing job!', 'Well done!', 'Excellent!', 'You got it!'],
  'hi-IN': ['बहुत अच्छे!', 'शाबाश!', 'बहुत बढ़िया!'],
  'te-IN': ['చాలా బాగుంది!', 'అద్భుతం!', 'బాగా చేసావు!'],
}

/** Pick a random praise line so repeated correct answers do not sound canned. */
export function randomPraise(language: VoiceLanguage): string {
  const bank = PRAISE_PHRASES[language] ?? PRAISE_PHRASES['en-IN']
  return bank[Math.floor(Math.random() * bank.length)]
}

/**
 * Speak a celebration line.
 *
 * `englishLine` is an optional module-specific sentence ("You found the way
 * out!"). It is used only for en-IN, because those lines have no Hindi/Telugu
 * translations — for other languages we fall back to the shared praise bank
 * rather than have a Hindi voice read an English sentence.
 */
export function staadPraise(language: VoiceLanguage, englishLine?: string): void {
  const text = language === 'en-IN' && englishLine ? englishLine : randomPraise(language)
  staadSpeak({ text, language, type: 'praise' })
}

/* Prosody per utterance type. Rates sit a little under the engine default so a
   child can follow. Pitch stays close to neutral: a raised pitch audibly bends
   vowels on several engines (the Hindi/Telugu fallbacks most of all), which is
   heard as mispronunciation. */
const PROSODY: Record<SpeechType, { rate: number; pitch: number }> = {
  instruction: { rate: 0.9, pitch: 1.0 },
  praise: { rate: 0.95, pitch: 1.08 },
  feedback: { rate: 0.9, pitch: 1.0 },
}

/* A word or two on its own — Word Building's model word, a sorted item's name,
   a calculator key — is the thing the child is meant to copy, so it is said a
   little slower than running speech. Praise keeps its livelier pace. */
const SHORT_LINE_RATE = 0.82

/* Ordered match strategies per language. Each entry is tried in turn against the
   installed voice list; the best-quality hit of the first strategy that matches
   anything wins. `nameHints` catch voices that expose a generic lang tag but are
   regional by name (e.g. Microsoft's "Heera - English (India)"). `onlyLangs`
   keeps a name hint from matching the wrong language: "Microsoft Hemant - Hindi
   (India)" contains "india" too, and must never be picked to read English. */
interface MatchStep { langPrefixes: string[]; nameHints: string[]; onlyLangs?: string[] }

const MATCH_CHAIN: Record<VoiceLanguage, MatchStep[]> = {
  'en-IN': [
    { langPrefixes: ['en-in'], nameHints: [] },
    { langPrefixes: [], nameHints: ['india', 'indian', 'heera', 'ravi', 'neerja', 'prabhat'], onlyLangs: ['en'] },
    // Any good English voice before a Hindi one. A Hindi voice gives an Indian
    // accent but reads English words through Hindi letter-to-sound rules, which
    // mispronounces exactly the words the speech modules are teaching.
    { langPrefixes: ['en'], nameHints: [] },
    { langPrefixes: ['hi-in', 'hi'], nameHints: ['हिन्दी', 'hindi'] },
  ],
  'hi-IN': [
    { langPrefixes: ['hi-in', 'hi'], nameHints: ['हिन्दी', 'hindi'] },
    { langPrefixes: ['en-in'], nameHints: ['india', 'indian'], onlyLangs: ['en'] },
    { langPrefixes: ['en'], nameHints: [] },
  ],
  'te-IN': [
    { langPrefixes: ['te-in', 'te'], nameHints: ['telugu', 'తెలుగు'] },
    // Read through teluguToDevanagari() — see enqueue().
    { langPrefixes: ['hi-in', 'hi'], nameHints: ['हिन्दी', 'hindi'] },
    { langPrefixes: ['en-in'], nameHints: ['india', 'indian'], onlyLangs: ['en'] },
    { langPrefixes: ['en'], nameHints: [] },
  ],
}

/** Resolution outcome, cached per language for the rest of the session. */
interface ResolvedVoice {
  voice: SpeechSynthesisVoice | null
  /** true when we got a genuinely region-appropriate voice. */
  exact: boolean
  /** Which strategy matched, for diagnostics. */
  via: string
}

const resolvedCache = new Map<VoiceLanguage, ResolvedVoice>()
const warnedFor = new Set<string>()

function supported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window
}

function voiceLang(voice: SpeechSynthesisVoice): string {
  return (voice.lang || '').toLowerCase().replace(/_/g, '-')
}

function matches(voice: SpeechSynthesisVoice, { langPrefixes, nameHints, onlyLangs }: MatchStep): boolean {
  const lang = voiceLang(voice)
  const name = (voice.name || '').toLowerCase()
  if (onlyLangs && lang && !onlyLangs.some((p) => lang === p || lang.startsWith(`${p}-`))) return false
  if (langPrefixes.some((p) => lang === p || lang.startsWith(`${p}-`))) return true
  if (nameHints.some((h) => name.includes(h))) return true
  return false
}

/* macOS ships joke/effect voices tagged en-US ("Albert", "Bad News", "Zarvox"…)
   that come early in the list. A plain "first English voice" pick can land on
   one, and they cannot pronounce anything clearly. */
const NOVELTY_VOICES = /\b(albert|bad news|bahh|bells|boing|bubbles|cellos|deranged|fred|good news|hysterical|jester|junior|kathy|organ|princess|ralph|superstar|trinoids|whisper|wobble|zarvox)\b/

/** Rough clarity ranking; higher is better. Only compares voices of one step. */
function voiceQuality(voice: SpeechSynthesisVoice): number {
  const name = (voice.name || '').toLowerCase()
  const uri = (voice.voiceURI || '').toLowerCase()
  const lang = voiceLang(voice)
  let score = 0
  if (NOVELTY_VOICES.test(name)) score -= 100
  // eSpeak / speech-dispatcher voices (Linux) are formant synthesis: robotic and
  // the most error-prone on vowels.
  if (name.includes('espeak') || uri.includes('espeak') || name.includes('mbrola') || name.includes('+')) score -= 30
  if (/\b(natural|neural|online|enhanced|premium|wavenet|studio)\b/.test(name)) score += 20
  if (name.includes('google')) score += 10
  if (name.includes('microsoft') || name.includes('siri')) score += 4
  // For a generic English fallback, British then American spelling/phonology is
  // the closer match to Indian English ("zed", non-rhotic vowels).
  if (lang === 'en-gb') score += 3
  else if (lang === 'en-us') score += 2
  if (voice.default) score += 1
  return score
}

function pickBest(candidates: SpeechSynthesisVoice[]): SpeechSynthesisVoice {
  let best = candidates[0]
  let bestScore = voiceQuality(best)
  for (let i = 1; i < candidates.length; i++) {
    const s = voiceQuality(candidates[i])
    if (s > bestScore) { best = candidates[i]; bestScore = s }
  }
  return best
}

function resolveVoice(language: VoiceLanguage): ResolvedVoice {
  const cached = resolvedCache.get(language)
  if (cached) return cached

  const voices = supported() ? window.speechSynthesis.getVoices() : []
  // Voice list not populated yet — do NOT cache, so a later call can retry once
  // the browser has loaded them.
  if (!voices.length) return { voice: null, exact: false, via: 'voices-not-loaded' }

  const chain = MATCH_CHAIN[language]
  for (let i = 0; i < chain.length; i++) {
    const step = chain[i]
    const hits = voices.filter((v) => matches(v, step))
    if (hits.length) {
      // Only the first strategy is a true regional match; the rest are proxies.
      const result: ResolvedVoice = {
        voice: pickBest(hits),
        exact: i === 0,
        via: i === 0 ? 'exact' : `fallback:${step.langPrefixes.join('/') || step.nameHints.join('/')}`,
      }
      resolvedCache.set(language, result)
      warnIfDegraded(language, result, voices)
      return result
    }
  }

  const result: ResolvedVoice = { voice: null, exact: false, via: 'none' }
  resolvedCache.set(language, result)
  warnIfDegraded(language, result, voices)
  return result
}

function warnIfDegraded(language: VoiceLanguage, r: ResolvedVoice, voices: SpeechSynthesisVoice[]) {
  if (r.exact) return
  if (warnedFor.has(language)) return
  warnedFor.add(language)

  if (!r.voice) {
    console.warn(
      `[staadVoice] No voice at all matched "${language}" on this browser. Speech will use ` +
        `the browser default voice, whose accent is unknown and likely not Indian. ` +
        `Installed voices: ${voices.length}.`
    )
    return
  }
  console.warn(
    `[staadVoice] No "${language}" voice is installed on this browser. Falling back to ` +
      `"${r.voice.name}" (${r.voice.lang}) via ${r.via}. The accent will NOT be a genuine ` +
      `${language} accent. Reliable Indian/Hindi/Telugu voices require a cloud TTS service. ` +
      `Installed voices: ${voices.map((v) => `${v.name} [${v.lang}]`).join(', ')}`
  )
}

/* ---------------------------------------------------------------------------
   Pronunciation normaliser
--------------------------------------------------------------------------- */

/* Built with new RegExp so the `u`-flag property escapes are not down-levelled
   or rejected for the ES2017 compile target. */
// Emoji and their modifiers (variation selectors, skin tones, keycap, flags).
const EMOJI = new RegExp('[\\p{Extended_Pictographic}\\u{1F1E6}-\\u{1F1FF}\\u{1F3FB}-\\u{1F3FF}\\u{FE0E}\\u{FE0F}\\u{20E3}]', 'gu')
// Zero-width joiners left behind by emoji sequences. A ZWJ between two Indic
// letters is real orthography and is kept.
const STRAY_ZWJ = /(^|[^\u0900-\u0DFF])\u200D|\u200D(?=[^\u0900-\u0DFF]|$)/g

// Any letter or digit in any script: a line without one has nothing to say.
const SAYABLE = new RegExp('[\\p{L}\\p{N}]', 'u')

const DEVANAGARI = /[\u0900-\u097F]/
const TELUGU = /[\u0C00-\u0C7F]/
const LATIN = /[A-Za-z]/

/** Spoken words for maths symbols and the few other symbols worth saying. */
const SYMBOL_WORDS: Record<VoiceLanguage, Record<'+' | '-' | '*' | '/' | '=' | '%' | '&', string>> = {
  'en-IN': { '+': 'plus', '-': 'minus', '*': 'times', '/': 'divided by', '=': 'equals', '%': 'percent', '&': 'and' },
  'hi-IN': { '+': 'प्लस', '-': 'माइनस', '*': 'गुणा', '/': 'भाग', '=': 'बराबर', '%': 'प्रतिशत', '&': 'और' },
  'te-IN': { '+': 'ప్లస్', '-': 'మైనస్', '*': 'గుణించు', '/': 'భాగించు', '=': 'సమానం', '%': 'శాతం', '&': 'మరియు' },
}

/** Alternative glyphs folded onto the keys of SYMBOL_WORDS. */
const SYMBOL_ALIASES: Record<string, '+' | '-' | '*' | '/' | '='> = {
  '+': '+', '-': '-', '−': '-', '–': '-', '*': '*', '×': '*', 'x': '*', 'X': '*',
  '/': '/', '÷': '/', '=': '=',
}

const EN_ABBREVIATIONS: [RegExp, string][] = [
  [/\be\.g\./gi, 'for example'],
  [/\bi\.e\./gi, 'that is'],
  [/\betc\./gi, 'et cetera'],
  [/\bvs\.?(?=\s)/gi, 'versus'],
  [/\bOK\b/g, 'okay'],
  [/\bMr\.(?=\s)/g, 'Mister'],
  [/\bMrs\.(?=\s)/g, 'Missus'],
  [/\bDr\.(?=\s)/g, 'Doctor'],
]

/** ALL-CAPS words that really are said letter by letter / as acronyms. */
const KEEP_CAPS = new Set(['TV', 'SOS', 'ABC', 'NASA', 'UNICEF'])

/**
 * Rewrite display text into what should actually be said.
 *
 * Exported so the dev diagnostics page can show the result; modules do not need
 * to call it — staadSpeak() applies it to every line.
 */
export function normaliseForSpeech(raw: string, language: VoiceLanguage): string {
  const words = SYMBOL_WORDS[language] ?? SYMBOL_WORDS['en-IN']
  let t = String(raw)

  // 1. Emoji are either read by name ("party popper") or produce a garbled
  //    pause; they are decoration, never content.
  t = t.replace(EMOJI, '').replace(STRAY_ZWJ, '$1')

  // 2. Ellipses read as "dot dot dot" or an abrupt stop: make them a pause.
  t = t.replace(/\u2026|\.{2,}/g, ', ')

  // 3. Whole-line symbols (a calculator key on its own).
  const bare = t.trim()
  if (Object.prototype.hasOwnProperty.call(SYMBOL_ALIASES, bare) && bare.toLowerCase() !== 'x') {
    return words[SYMBOL_ALIASES[bare]]
  }
  if (bare === '%' || bare === '&') return words[bare]

  // 4. Arithmetic between numbers: "7*3" / "7 × 3" / "12/4" / "9 - 2" / "2+2=4".
  //    The right-hand digit is a lookahead so chains ("1+2+3") all convert.
  t = t.replace(/(\d)\s*([+\-−\u2013*×xX/÷=])\s*(?=\d)/g, (_m, d: string, op: string) => `${d} ${words[SYMBOL_ALIASES[op]]} `)
  t = t.replace(/(\d)\s*=(?=\s|$)/g, (_m, d: string) => `${d} ${words['=']}`)
  t = t.replace(/(^|\s)=\s*/g, (_m, p: string) => `${p}${words['=']} `)
  // A negative number: "-3", "Equals -3", "(−5".
  t = t.replace(/(^|[\s(:,])[-−\u2013](?=\d)/g, (_m, p: string) => `${p}${words['-']} `)
  t = t.replace(/(\d)\s*%/g, (_m, d: string) => `${d} ${words['%']}`)
  t = t.replace(/\s*&\s*/g, ` ${words['&']} `)
  // Dashes used as pauses (after the maths, so "9 - 2" is already "minus").
  t = t.replace(/\s+[\u2013\u2014-]+\s+/g, ', ').replace(/\u2014/g, ', ')

  // 5. English-specific rules. Only Latin text is touched, so Hindi and Telugu
  //    lines (and Telugu-script English words) pass through unchanged.
  if (LATIN.test(t)) {
    for (const [re, rep] of EN_ABBREVIATIONS) t = t.replace(re, rep)

    // Single letters must come out as the letter NAME. A lowercase "a" on its own
    // is read as the article "uh"; uppercase with a full stop is read as "ay".
    if (/^\s*[A-Za-z]\s*[.!?]?\s*$/.test(t)) return `${t.trim()[0].toUpperCase()}.`
    // "letter a", or a quoted "a" → the letter name.
    t = t.replace(/\b(letter)\s+([a-z])\b/gi, (_m, w: string, l: string) => `${w} ${l.toUpperCase()}`)
    t = t.replace(/["\u201C]([a-z])["\u201D]/gi, (_m, l: string) => l.toUpperCase())
    // A spelled-out word, "c-a-t" or "c a t" → "C, A, T" so each letter is named
    // rather than blended into a non-word.
    t = t.replace(/\b[a-z](?:-[a-z])+\b/gi, (m) => m.split('-').map((l) => l.toUpperCase()).join(', '))
    t = t.replace(/\b[a-z](?:[ ,]+[a-z]\b){2,}/gi, (m) => m.split(/[ ,]+/).map((l) => l.toUpperCase()).join(', '))

    // ALL-CAPS words are spelled out as acronyms ("GREAT" → "G-R-E-A-T"). In a
    // line that is shouted throughout ("GREAT JOB") short words are too.
    const shouted = !/[a-z]/.test(t) && (t.match(/[A-Z]{2,}/g) ?? []).length >= 2
    t = t.replace(shouted ? /\b[A-Z]{2,}\b/g : /\b[A-Z]{4,}\b/g, (w) =>
      KEEP_CAPS.has(w) ? w : w[0] + w.slice(1).toLowerCase()
    )

    // Hyphenated / slashed words: "well-done" → "well done", "boy/girl" → "boy or girl".
    t = t.replace(/([A-Za-z])-(?=[A-Za-z])/g, '$1 ')
    t = t.replace(/([A-Za-z])\s*\/\s*(?=[A-Za-z])/g, '$1 or ')
  }

  // 6. Anything left that a voice would read by name ("asterisk", "slash",
  //    "hash", "underscore") or stumble over.
  t = t.replace(/[*_#~^|<>{}[\]\\/]/g, ' ')
  t = t.replace(/["\u201C\u201D]/g, '')
  t = t.replace(/[\u2022\u00B7]/g, ', ')

  // 7. Tidy whitespace and pause punctuation.
  t = t
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?;:\u0964])/g, '$1')
    .replace(/,(\s*,)+/g, ',')
    .replace(/^[\s,;:]+/, '')
    .replace(/[\s,;:]+$/, '')
    .trim()

  // Nothing pronounceable left (e.g. the line was only emoji).
  return SAYABLE.test(t) ? t : ''
}

/**
 * A line in one script but tagged with another language is read by a voice that
 * does not know those letters: a Hindi voice reads an English sentence through
 * Hindi rules, a Telugu voice may spell Latin text letter by letter, an English
 * voice skips Devanagari. Route such lines to the voice for their script. Mixed
 * lines (a Hindi sentence quoting an English word) keep the requested language.
 */
function languageForScript(text: string, requested: VoiceLanguage): VoiceLanguage {
  const hasLatin = LATIN.test(text)
  const hasDeva = DEVANAGARI.test(text)
  const hasTelugu = TELUGU.test(text)
  if (requested === 'en-IN') {
    if (hasLatin) return requested
    if (hasDeva && !hasTelugu) return 'hi-IN'
    if (hasTelugu && !hasDeva) return 'te-IN'
    return requested
  }
  const ownScript = requested === 'hi-IN' ? hasDeva : hasTelugu
  if (!ownScript && hasLatin) return 'en-IN'
  return requested
}

/* Telugu and Devanagari share the ISCII-derived layout, so most letters sit
   exactly 0x300 apart. The exceptions are sounds Hindi writes differently. */
const TE_TO_DEVA_SPECIAL: Record<number, string> = {
  0x0c0e: 'ए', // ఎ short e — Hindi voices do not know ऎ
  0x0c12: 'ओ', // ఒ short o — likewise ऒ
  0x0c46: 'े', // ె
  0x0c4a: 'ो', // ొ
  0x0c31: 'र', // ఱ (archaic trilled r)
}

/**
 * Transliterate Telugu script to Devanagari for a Hindi voice. Used only when no
 * Telugu voice is installed: the Hindi fallback cannot read Telugu letters at
 * all (it skips them or spells code points), but reads the same sounds written
 * in Devanagari close to how a Telugu speaker would say them.
 */
function teluguToDevanagari(text: string): string {
  let out = ''
  for (const ch of text) {
    const c = ch.codePointAt(0) as number
    if (c < 0x0c00 || c > 0x0c7f) { out += ch; continue }
    const special = TE_TO_DEVA_SPECIAL[c]
    if (special !== undefined) { out += special; continue }
    if ((c >= 0x0c01 && c <= 0x0c4d) || (c >= 0x0c60 && c <= 0x0c6f)) out += String.fromCodePoint(c - 0x300)
    // Length marks and fraction signs have no spoken Devanagari equivalent.
  }
  return out
}

/* Chrome stops a single utterance after roughly 15 seconds of speech, mid-word.
   Long lines are split at sentence, then clause, then word boundaries so no one
   utterance gets near that limit. */
const MAX_CHUNK = 180

function chunkForSpeech(text: string): string[] {
  if (text.length <= MAX_CHUNK) return [text]
  const pieces: string[] = []
  for (const sentence of text.match(/[^.!?\u0964]+[.!?\u0964]*\s*/g) ?? [text]) {
    if (sentence.length <= MAX_CHUNK) { pieces.push(sentence); continue }
    for (const clause of sentence.match(/[^,;:]+[,;:]*\s*/g) ?? [sentence]) {
      if (clause.length <= MAX_CHUNK) { pieces.push(clause); continue }
      pieces.push(...(clause.match(/\S+\s*/g) ?? [clause]))
    }
  }
  // Re-pack the pieces greedily so short sentences still share an utterance.
  const out: string[] = []
  let cur = ''
  for (const p of pieces) {
    if (cur && (cur + p).length > MAX_CHUNK) { out.push(cur.trim()); cur = '' }
    cur += p
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

/* Speak calls that arrive before the browser has populated getVoices() are held
   here briefly rather than played with the wrong voice. */
let pending: SpeakOptions[] = []
let listening = false

function flushPending() {
  const queued = pending
  pending = []
  for (const opts of queued) enqueue(opts)
}

function watchForVoices() {
  if (listening || !supported()) return
  listening = true
  const onChange = () => {
    resolvedCache.clear()
    flushPending()
  }
  window.speechSynthesis.addEventListener?.('voiceschanged', onChange, { once: true })
  // Safety net: some browsers never fire voiceschanged. Speak anyway rather than
  // stay silent.
  setTimeout(() => {
    if (pending.length) flushPending()
  }, 1200)
}

/* Chrome and Safari can garbage-collect an utterance that is still being spoken,
   which truncates the line mid-word. Holding a reference until it reports back is
   the standard workaround. */
const inFlight = new Set<SpeechSynthesisUtterance>()

/* Chrome can also leave synthesis paused part-way through a long queue. The
   main guard against its ~15 second cut-off is chunkForSpeech(); this timer is
   a cheap second line, since resume() is a no-op when nothing is paused. */
let keepAlive: ReturnType<typeof setInterval> | null = null

function startKeepAlive() {
  if (keepAlive || !supported()) return
  keepAlive = setInterval(() => {
    const synth = window.speechSynthesis
    if (!synth.speaking && !synth.pending) { stopKeepAlive(); return }
    synth.resume()
  }, 5000)
}

function stopKeepAlive() {
  if (!keepAlive) return
  clearInterval(keepAlive)
  keepAlive = null
}

function enqueue({ text, language, type, onEnd }: SpeakOptions) {
  if (!supported() || !text) return
  const synth = window.speechSynthesis
  const resolved = resolveVoice(language)
  const voice = resolved.voice

  let spoken = text
  if (language === 'te-IN' && voice && voiceLang(voice).startsWith('hi')) {
    spoken = teluguToDevanagari(spoken)
  }

  const { rate, pitch } = PROSODY[type] ?? PROSODY.instruction
  const wordCount = spoken.split(/\s+/).filter(Boolean).length
  const lineRate = type !== 'praise' && wordCount <= 2 ? Math.min(rate, SHORT_LINE_RATE) : rate

  let fired = false
  const chunks = chunkForSpeech(spoken)
  chunks.forEach((chunk, i) => {
    const utterance = new SpeechSynthesisUtterance(chunk)
    const isLast = i === chunks.length - 1
    // `error` covers the cancel path: browsers differ on whether an interrupted
    // utterance ends or errors, so listen for both and de-duplicate.
    const settle = (interrupted: boolean) => {
      if (!inFlight.has(utterance)) return
      inFlight.delete(utterance)
      if (!inFlight.size) stopKeepAlive()
      if ((isLast || interrupted) && !fired) {
        fired = true
        onEnd?.()
      }
    }
    utterance.onend = () => settle(false)
    utterance.onerror = () => settle(true)
    utterance.rate = lineRate
    utterance.pitch = pitch
    // The tag must agree with the voice: on Android and Safari a mismatched lang
    // makes the engine swap to its own default voice for that language. With no
    // voice object, the requested tag is still set — some engines honour it.
    utterance.lang = voice?.lang || language
    if (voice) utterance.voice = voice
    inFlight.add(utterance)
    synth.speak(utterance)
  })
  // A tab that was backgrounded can leave synthesis paused, in which case the
  // new line is queued but never heard.
  if (synth.paused) synth.resume()
  startKeepAlive()
}

/* Chrome drops (or plays only the first syllable of) an utterance passed to
   speak() in the same tick as cancel(). Lines that arrive within this window of
   a real cancel are held and released together, in order, once it has settled. */
const CANCEL_SETTLE_MS = 120
let cancelledAt = 0
let settleQueue: SpeakOptions[] = []
let settleTimer: ReturnType<typeof setTimeout> | null = null

function flushSettleQueue() {
  settleTimer = null
  const queued = settleQueue
  settleQueue = []
  for (const opts of queued) dispatch(opts)
}

function dispatch(options: SpeakOptions) {
  // Voices unavailable so far: hold the line and retry once they load, so the
  // first utterance of a session is not the one with the wrong accent.
  if (!window.speechSynthesis.getVoices().length) {
    pending.push(options)
    watchForVoices()
    return
  }
  enqueue(options)
}

/**
 * Speak a line. The only speech entry point modules should use.
 * Does not cancel what is already playing — call staadCancel() first when a
 * module needs to interrupt itself.
 *
 * The text is normalised for pronunciation (see normaliseForSpeech) and routed
 * to the voice matching its script, so modules can pass display strings as-is.
 */
// The therapist's plan can leave voice (TTS) out; the session room sets this
// from /api/livekit-token. Default on, so pages outside a session still speak.
let voiceAllowed = true

/** Turn spoken output on or off for this page (plan's "Voice (TTS)" switch). */
export function setVoiceAllowed(allowed: boolean): void {
  voiceAllowed = allowed
  if (!allowed) staadCancel()
}

export function isVoiceAllowed(): boolean {
  return voiceAllowed
}

export function staadSpeak(options: SpeakOptions): void {
  if (!options.text) return
  if (!voiceAllowed) {
    // Still tell a chaining caller the line "ended", so its flow moves on.
    if (options.onEnd) setTimeout(options.onEnd, 0)
    return
  }
  const neural = isZonos3Active()
  if (!neural && !supported()) return
  const language = languageForScript(options.text, options.language)
  const text = normaliseForSpeech(options.text, language)
  if (!text) {
    // Nothing sayable (an emoji-only line): still tell a chaining caller it ended.
    if (options.onEnd) setTimeout(options.onEnd, 0)
    return
  }
  const prepared: SpeakOptions = { ...options, text, language }

  if (neural) {
    speakZonos3({
      text,
      language,
      onEnd: options.onEnd,
      // Generation failed before any audio: say it with the browser voice.
      fallback: () => (supported() ? dispatch(prepared) : options.onEnd?.()),
    })
    return
  }

  const wait = cancelledAt + CANCEL_SETTLE_MS - Date.now()
  if (wait > 0) {
    settleQueue.push(prepared)
    if (!settleTimer) settleTimer = setTimeout(flushSettleQueue, wait)
    return
  }
  dispatch(prepared)
}

/** Stop anything currently being spoken (and drop anything queued here). */
export function staadCancel(): void {
  cancelZonos3()
  pending = []
  settleQueue = []
  if (settleTimer) { clearTimeout(settleTimer); settleTimer = null }
  if (!supported()) return
  const synth = window.speechSynthesis
  // Only a real cancel triggers Chrome's swallowed-next-utterance bug, so only a
  // real cancel arms the settle delay. cancel() fires end/error on the live
  // utterances, which clears inFlight through the normal path.
  if (synth.speaking || synth.pending || synth.paused || inFlight.size) {
    synth.cancel()
    cancelledAt = Date.now()
  }
  stopKeepAlive()
}

/**
 * Diagnostics for the language toggle / dev verification: what did we actually
 * resolve for this language on this browser?
 */
export function getVoiceDiagnostics(language: VoiceLanguage): ResolvedVoice & { installed: number } {
  const r = resolveVoice(language)
  const installed = supported() ? window.speechSynthesis.getVoices().length : 0
  return { ...r, installed }
}
