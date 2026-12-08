// Reads live-translated captions aloud on the listener's device.
//
// When live translation is on, the other participant's lines arrive already
// translated into this viewer's language (ai/stt/translate.py →
// useSessionTranscription → CaptionOverlay). CaptionOverlay hands each one
// here, and it is spoken with:
//   - the on-device ZONOS3 voice, when this device turned "HD" on and it has
//     loaded (zonos3.ts), in any of the 12 caption languages, otherwise
//   - a browser voice installed for that language. With no such voice the line
//     stays caption-only: a Hindi or English voice reading Tamil script says
//     nothing useful, so it is not attempted.
//
// Conversation runs faster than speech, so only the newest lines are kept:
// at most MAX_PENDING wait, and a line that waited past STALE_MS is dropped.
//
// While a line plays, onTranslationSpeaking() listeners hear `true`; the
// overlay silences this device's microphone for that time, so the played
// translation is not picked up, transcribed and translated back (echo
// cancellation does not cover speech played from the page).
//
// Module speech shares the ZONOS3 queue and speechSynthesis: a module's
// staadCancel() also cuts a translated line short. Accepted: the line is
// still on screen as a caption.

import { isVoiceAllowed, normaliseForSpeech, type VoiceLanguage } from './staadVoice'
import { isZonos3Active, speakZonos3, zonosVoiceForCaption } from './zonos3'

const MAX_PENDING = 2
const STALE_MS = 10_000

interface Pending {
  text: string
  code: string
  at: number
}

const pending: Pending[] = []
let busy = false
let announced = false
const listeners = new Set<(speaking: boolean) => void>()

function announce(speaking: boolean) {
  if (announced === speaking) return
  announced = speaking
  for (const l of listeners) {
    try {
      l(speaking)
    } catch {
      /* a listener must not stop playback */
    }
  }
}

/** Called with true when a translated line starts playing, false when the
 *  queue has drained. Returns an unsubscribe function. */
export function onTranslationSpeaking(listener: (speaking: boolean) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Queue a translated line in a two-letter caption language ('en', 'hi', ...). */
export function speakTranslation(text: string, code: string): void {
  const clean = text.trim()
  if (!clean || typeof window === 'undefined' || !isVoiceAllowed()) return
  pending.push({ text: clean, code, at: Date.now() })
  while (pending.length > MAX_PENDING) pending.shift()
  next()
}

/** Drop the lines still waiting (the line already playing finishes). */
export function clearTranslationSpeech(): void {
  pending.length = 0
  if (!busy) announce(false)
}

const STAAD_LANGUAGE: Record<string, VoiceLanguage> = { en: 'en-IN', hi: 'hi-IN', te: 'te-IN' }

function next() {
  if (busy) return
  let line: Pending | undefined
  do {
    line = pending.shift()
  } while (line && Date.now() - line.at > STALE_MS)
  if (!line) {
    announce(false)
    return
  }

  busy = true
  announce(true)
  let done = false
  // Some engines never fire end/error (an utterance dropped by a busy
  // speechSynthesis); don't let one stuck line silence the rest of the call.
  const guard = setTimeout(() => end(), Math.max(8_000, line.text.length * 180))
  function end() {
    if (done) return
    done = true
    clearTimeout(guard)
    busy = false
    next()
  }

  const staadLang = STAAD_LANGUAGE[line.code]
  const text = staadLang ? normaliseForSpeech(line.text, staadLang) : line.text
  if (!text.trim()) return end()

  const voice = zonosVoiceForCaption(line.code)
  const current = line
  if (voice && isZonos3Active()) {
    speakZonos3({ text, voice, onEnd: end, fallback: () => browserSpeak(text, current.code, end) })
  } else {
    browserSpeak(text, line.code, end)
  }
}

/** Browser-voice language tags to look for, best first. */
function langPrefixes(code: string): string[] {
  if (code === 'en') return ['en-in', 'en-gb', 'en']
  if (code === 'or') return [`or-in`, 'or', 'od-in', 'od']
  return [`${code}-in`, code]
}

function pickVoice(code: string): SpeechSynthesisVoice | null {
  const voices = window.speechSynthesis.getVoices()
  for (const prefix of langPrefixes(code)) {
    const hits = voices.filter((v) => {
      const lang = (v.lang || '').toLowerCase().replace(/_/g, '-')
      return lang === prefix || lang.startsWith(`${prefix}-`)
    })
    if (hits.length) {
      return hits.find((v) => /google|natural|neural|online/i.test(v.name)) ?? hits[0]
    }
  }
  return null
}

function browserSpeak(text: string, code: string, end: () => void) {
  if (!('speechSynthesis' in window)) return end()
  const synth = window.speechSynthesis
  const voices = synth.getVoices()
  const voice = pickVoice(code)
  // Voices loaded but none for this language: stay caption-only (see top).
  // English can still go to the default voice.
  if (!voice && voices.length > 0 && code !== 'en') return end()

  const u = new SpeechSynthesisUtterance(text)
  u.lang = code === 'en' ? 'en-IN' : code === 'or' ? 'or-IN' : `${code}-IN`
  if (voice) u.voice = voice
  u.rate = 0.95
  u.onend = end
  u.onerror = end
  synth.speak(u)
}
