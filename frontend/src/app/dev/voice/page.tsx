'use client'

// DEV-ONLY diagnostics for the shared voice utility.
//
// Shows what the Web Speech API actually offers on THIS browser/OS and what
// staadVoice resolves for each language, so the accent question can be answered
// with evidence instead of assumption. 404s in production.

import { useEffect, useState } from 'react'
import { notFound } from 'next/navigation'
import { doc, setDoc, getDoc, onSnapshot } from 'firebase/firestore'
import { db } from '@/lib/firestore'
import {
  staadSpeak,
  staadCancel,
  randomPraise,
  getVoiceDiagnostics,
  normaliseForSpeech,
  PRAISE_PHRASES,
  type VoiceLanguage,
} from '@/lib/voice/staadVoice'
import {
  useZonos3,
  setZonos3Enabled,
  setZonos3EnglishVoice,
  hasWebGpu,
  ENGLISH_VOICES,
  ZONOS3_MODELS_BASE,
  zonosVoiceFor,
  type EnglishVoice,
} from '@/lib/voice/zonos3'
import WordBuilding from '@/components/modules/sld/WordBuilding'
import DragDropSorting from '@/components/modules/id/DragDropSorting'

const LANGS: VoiceLanguage[] = ['en-IN', 'hi-IN', 'te-IN']

/* Lines that browser voices used to misread, as the modules pass them. The
   table shows what staadSpeak() actually sends to the engine after
   normaliseForSpeech(), with a button to hear it. */
const PRONUNCIATION_SAMPLES: { text: string; language: VoiceLanguage; note: string }[] = [
  { text: 'A', language: 'en-IN', note: 'Drag & Drop letter tile' },
  { text: 'a', language: 'en-IN', note: 'lone lowercase letter (was "uh")' },
  { text: '*', language: 'en-IN', note: 'calculator key' },
  { text: '/', language: 'en-IN', note: 'calculator key' },
  { text: 'Equals -3', language: 'en-IN', note: 'calculator result' },
  { text: '12 ÷ 4 = 3', language: 'en-IN', note: 'maths symbols' },
  { text: '⭐⭐ Great job!', language: 'en-IN', note: 'emoji in text' },
  { text: 'GREAT JOB', language: 'en-IN', note: 'all caps' },
  { text: 'c-a-t', language: 'en-IN', note: 'spelled word' },
  { text: 'Say: "I am having the thought that…"', language: 'en-IN', note: 'quotes + ellipsis' },
  { text: 'You found the way out', language: 'hi-IN', note: 'English line in a Hindi session (routed to English voice)' },
  { text: 'బాగా చేసావు!', language: 'te-IN', note: 'Telugu (transliterated if only a Hindi voice exists)' },
]

/* Lines in each module language, to judge the on-device voice by ear. */
const ZONOS_SAMPLES: { text: string; language: VoiceLanguage }[] = [
  { text: 'Well done! Now drag the red apple into the basket.', language: 'en-IN' },
  { text: 'Say: "I am having the thought that I am not good enough."', language: 'en-IN' },
  { text: 'You scored 12 out of 15. 7 + 5 = 12.', language: 'en-IN' },
  { text: 'शाबाश! अब लाल सेब को टोकरी में रखो।', language: 'hi-IN' },
  { text: 'చాలా బాగుంది! ఇప్పుడు ఎర్ర ఆపిల్‌ను బుట్టలో పెట్టు.', language: 'te-IN' },
]

const MB = (n: number) => `${(n / 1e6).toFixed(0)} MB`

/** Load / test panel for the on-device ZONOS3 voice (lib/voice/zonos3.ts). */
function Zonos3Panel() {
  const z = useZonos3()
  const [webgpu, setWebgpu] = useState<boolean | null>(null)
  const [lastMs, setLastMs] = useState<string>('')
  useEffect(() => setWebgpu(hasWebGpu()), [])

  const btn: React.CSSProperties = { padding: '5px 10px', borderRadius: 8, border: '1px solid #e7eaef', background: '#f3f5f8', cursor: 'pointer', fontSize: 12, fontWeight: 600 }
  const p = z.progress
  const pct = p && p.total > 0 ? Math.min(100, (p.loaded / p.total) * 100) : 0
  const routed = z.enabled && z.status === 'ready'

  return (
    <div style={{ maxWidth: 900, marginBottom: 28, padding: 16, borderRadius: 12, border: '1px solid #e7eaef', background: '#fafbfc' }}>
      <h2 style={{ fontSize: 15, fontWeight: 700, marginBottom: 6 }}>On-device neural voice: ZONOS3-Mini (experimental)</h2>
      <p style={{ fontSize: 12, color: '#6b7280', marginBottom: 12, lineHeight: 1.6 }}>
        Runs Zyphra&apos;s ZONOS3-Mini on this device&apos;s GPU over WebGPU. The first load downloads about 1 GB of weights
        from Hugging Face, which the browser then keeps in Cache Storage. While it is on and loaded, every module line
        goes through it; anything it cannot generate falls back to the browser voice. Only this browser is affected.
      </p>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 13, marginBottom: 12 }}>
        <span>WebGPU: <strong style={{ color: webgpu ? '#2f9457' : '#b91c1c' }}>{webgpu === null ? '…' : webgpu ? 'available' : 'not available'}</strong></span>
        <span>status: <strong>{z.status}</strong>{z.enabled ? ' (opted in)' : ''}</span>
        <span>module speech goes to: <strong style={{ color: routed ? '#2f9457' : '#6b7280' }}>{routed ? 'ZONOS3' : 'browser voice'}</strong></span>
      </div>
      {z.status === 'loading' && (
        <div style={{ marginBottom: 12 }}>
          <div style={{ height: 8, background: '#e7eaef', borderRadius: 999, overflow: 'hidden' }}>
            <div style={{ width: `${pct}%`, height: '100%', background: '#4a7c6f', transition: 'width 0.2s' }} />
          </div>
          <div style={{ fontSize: 11, color: '#6b7280', marginTop: 4 }}>
            {p ? `${MB(p.loaded)} of ${p.total ? MB(p.total) : '…'} (${MB(p.fetched)} over the network, the rest from cache)` : 'starting…'}
          </div>
        </div>
      )}
      {z.error && (
        <div style={{ fontSize: 12, color: '#b91c1c', marginBottom: 12, fontFamily: 'monospace' }}>{z.error}</div>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
        <button style={btn} onClick={() => { staadCancel(); setZonos3Enabled(!z.enabled) }}>
          {z.enabled ? 'Turn off (use browser voice)' : 'Turn on and download (~1 GB)'}
        </button>
        <label style={{ fontSize: 12 }}>
          English voice:{' '}
          <select
            value={z.englishVoice}
            onChange={(e) => setZonos3EnglishVoice(e.target.value as EnglishVoice)}
            style={{ fontSize: 12, padding: '3px 6px', borderRadius: 6, border: '1px solid #d8dce2' }}
          >
            {(Object.keys(ENGLISH_VOICES) as EnglishVoice[]).map((k) => (
              <option key={k} value={k}>{ENGLISH_VOICES[k].label}</option>
            ))}
          </select>
        </label>
        <button style={btn} onClick={() => staadCancel()}>Stop</button>
        {lastMs && <span style={{ fontSize: 12, color: '#4b5563' }}>last line: {lastMs}</span>}
      </div>
      <table style={{ borderCollapse: 'collapse', width: '100%' }}>
        <tbody>
          {ZONOS_SAMPLES.map(({ text, language }) => (
            <tr key={text}>
              <td style={{ padding: '6px 8px', fontSize: 13, borderBottom: '1px solid #e7eaef' }}>{text}</td>
              <td style={{ padding: '6px 8px', fontSize: 11, color: '#6b7280', borderBottom: '1px solid #e7eaef', whiteSpace: 'nowrap' }}>
                {language} · {zonosVoiceFor(language, z.englishVoice).label}
              </td>
              <td style={{ padding: '6px 8px', borderBottom: '1px solid #e7eaef' }}>
                <button
                  style={btn}
                  onClick={() => {
                    staadCancel()
                    const t0 = performance.now()
                    setLastMs('speaking…')
                    staadSpeak({
                      text,
                      language,
                      type: 'instruction',
                      onEnd: () => setLastMs(`${((performance.now() - t0) / 1000).toFixed(1)} s to end (${routed ? 'ZONOS3' : 'browser voice'})`),
                    })
                  }}
                >
                  Speak
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{ fontSize: 11, color: '#9aa0a6', marginTop: 8, wordBreak: 'break-all' }}>weights: {ZONOS3_MODELS_BASE}</div>
    </div>
  )
}

export default function VoiceDiagnosticsPage() {
  if (process.env.NODE_ENV === 'production') notFound()

  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([])
  const [ready, setReady] = useState(false)

  /* --- Real-Firestore verification rig ---------------------------------------
     Earlier testing here used a session id with no document, so every module
     updateDoc() failed into an empty catch and the UI only ever showed local
     state. The doc is now created explicitly, the role is switchable, and the
     PERSISTED value is read back through an independent listener so a passing
     test cannot be faked by local state. */
  const [docReady, setDocReady] = useState(false)
  const [role, setRole] = useState<'therapist' | 'client'>('therapist')
  const [persisted, setPersisted] = useState<{ lang?: unknown; updatedAt?: unknown; exists: boolean }>({ exists: false })

  useEffect(() => {
    // Create ONLY if absent. `setDoc({ moduleState: {} }, { merge: true })` looks
    // harmless but an empty map REPLACES the field instead of deep-merging, so a
    // bootstrap like that wipes moduleState on every page load.
    ;(async () => {
      const ref = doc(db, 'liveSessions', 'dev-voice')
      try {
        const snap = await getDoc(ref)
        if (!snap.exists()) {
          await setDoc(ref, {
            sessionId: 'dev-voice',
            moduleState: {},
            timestamps: { updatedAt: new Date().toISOString() },
          })
        }
      } catch (err) {
        console.warn('[dev/voice] bootstrap failed', err)
      }
      setDocReady(true)
    })()
  }, [])

  useEffect(() => {
    return onSnapshot(doc(db, 'liveSessions', 'dev-voice'), (snap) => {
      setPersisted({
        exists: snap.exists(),
        lang: snap.data()?.moduleState?.voiceLanguage,
        updatedAt: snap.data()?.timestamps?.updatedAt,
      })
    })
  }, [])

  useEffect(() => {
    const load = () => {
      const v = window.speechSynthesis.getVoices()
      if (v.length) {
        setVoices(v)
        setReady(true)
      }
    }
    load()
    window.speechSynthesis.addEventListener('voiceschanged', load)
    const t = setTimeout(load, 1500)
    return () => {
      window.speechSynthesis.removeEventListener('voiceschanged', load)
      clearTimeout(t)
    }
  }, [])

  const cell: React.CSSProperties = { padding: '8px 10px', borderBottom: '1px solid #e7eaef', fontSize: 13, verticalAlign: 'top' }

  return (
    <div style={{ padding: 28, fontFamily: 'system-ui, sans-serif', color: '#2b2f33', background: '#fff', minHeight: '100vh' }}>
      <h1 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>staadVoice diagnostics</h1>
      <p style={{ fontSize: 13, color: '#6b7280', marginBottom: 20 }}>
        Installed voices: <strong>{ready ? voices.length : 'loading…'}</strong>
      </p>

      <Zonos3Panel />

      <table style={{ borderCollapse: 'collapse', width: '100%', maxWidth: 900, marginBottom: 28 }}>
        <thead>
          <tr style={{ textAlign: 'left', background: '#f3f5f8' }}>
            <th style={cell}>Language</th>
            <th style={cell}>Resolved voice</th>
            <th style={cell}>Genuine regional match?</th>
            <th style={cell}>Test</th>
          </tr>
        </thead>
        <tbody>
          {LANGS.map((lang) => {
            const d = ready ? getVoiceDiagnostics(lang) : null
            return (
              <tr key={lang}>
                <td style={{ ...cell, fontWeight: 700 }}>{lang}</td>
                <td style={cell}>
                  {d ? (d.voice ? `${d.voice.name} [${d.voice.lang}]` : '— none —') : '…'}
                  <div style={{ fontSize: 11, color: '#9aa0a6' }}>via {d?.via ?? '…'}</div>
                </td>
                <td style={{ ...cell, fontWeight: 700, color: d?.exact ? '#2f9457' : '#c2410c' }}>
                  {d ? (d.exact ? 'YES' : 'NO — falling back') : '…'}
                </td>
                <td style={cell}>
                  <button
                    onClick={() => { staadCancel(); staadSpeak({ text: randomPraise(lang), language: lang, type: 'praise' }) }}
                    style={{ padding: '5px 10px', borderRadius: 8, border: '1px solid #e7eaef', background: '#f3f5f8', cursor: 'pointer', fontSize: 12, fontWeight: 600 }}
                  >
                    Speak praise
                  </button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>

      <h2 style={{ fontSize: 15, fontWeight: 700, marginBottom: 8 }}>Pronunciation check</h2>
      <table style={{ borderCollapse: 'collapse', width: '100%', maxWidth: 900, marginBottom: 28 }}>
        <thead>
          <tr style={{ textAlign: 'left', background: '#f3f5f8' }}>
            <th style={cell}>Module text</th>
            <th style={cell}>Sent to the voice</th>
            <th style={cell}>Case</th>
            <th style={cell}>Test</th>
          </tr>
        </thead>
        <tbody>
          {PRONUNCIATION_SAMPLES.map(({ text, language, note }) => (
            <tr key={`${language}-${text}`}>
              <td style={{ ...cell, fontFamily: 'monospace' }}>{text}</td>
              <td style={{ ...cell, fontFamily: 'monospace', fontWeight: 600 }}>{normaliseForSpeech(text, language)}</td>
              <td style={{ ...cell, color: '#6b7280' }}>{language} · {note}</td>
              <td style={cell}>
                <button
                  onClick={() => { staadCancel(); staadSpeak({ text, language, type: 'instruction' }) }}
                  style={{ padding: '5px 10px', borderRadius: 8, border: '1px solid #e7eaef', background: '#f3f5f8', cursor: 'pointer', fontSize: 12, fontWeight: 600 }}
                >
                  Speak
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2 style={{ fontSize: 15, fontWeight: 700, marginBottom: 8 }}>Praise bank</h2>
      <ul style={{ fontSize: 13, color: '#4b5563', marginBottom: 28, lineHeight: 1.7 }}>
        {LANGS.map((l) => (
          <li key={l}><strong>{l}</strong>: {PRAISE_PHRASES[l].join(' · ')}</li>
        ))}
      </ul>

      {/* The modules below write to the real liveSessions/dev-voice document that
          this page creates, so the toggle can be verified end to end. Open this
          page in two tabs and set one to therapist, one to client. */}
      <h2 style={{ fontSize: 15, fontWeight: 700, marginBottom: 8 }}>
        Firestore round-trip check (moduleState.voiceLanguage)
      </h2>
      <div style={{ marginBottom: 10, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button
          onClick={() => setRole(role === 'therapist' ? 'client' : 'therapist')}
          style={{ padding: '5px 11px', borderRadius: 8, border: '1px solid #d8dce2', background: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
        >
          this tab is: <strong>{role}</strong>
        </button>
        <span style={{ fontSize: 12, color: '#4b5563' }}>
          doc <code>liveSessions/dev-voice</code>:{' '}
          <strong style={{ color: persisted.exists ? '#2f9457' : '#b91c1c' }}>
            {persisted.exists ? 'exists' : 'missing'}
          </strong>
        </span>
      </div>
      <div style={{ marginBottom: 24, padding: '10px 12px', borderRadius: 10, background: '#f3f5f8', border: '1px solid #e7eaef', fontFamily: 'monospace', fontSize: 13 }}>
        persisted voiceLanguage ={' '}
        <strong style={{ color: '#2f6d5e' }}>{String(persisted.lang ?? '(unset)')}</strong>
        <div style={{ fontSize: 11, color: '#6b7280', marginTop: 4 }}>
          updatedAt = {String(persisted.updatedAt ?? '—')}
        </div>
      </div>

      <h2 style={{ fontSize: 15, fontWeight: 700, marginBottom: 8 }}>Migrated modules — toggle presence</h2>
      <div style={{ display: 'flex', gap: 16, marginBottom: 28, flexWrap: 'wrap' }}>
        {[
          { name: 'Word Building', node: <WordBuilding sessionId="dev-voice" role={role} isLocked={false} /> },
          { name: 'Drag & Drop Sorting', node: <DragDropSorting sessionId="dev-voice" role={role} isLocked={false} /> },
        ].map(({ name, node }) => (
          <div key={name} style={{ width: 420 }}>
            <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>{name}</div>
            <div style={{ height: 260, overflowY: 'auto', background: '#1c1c1c', borderRadius: 12, padding: 10 }}>
              {docReady ? node : <span style={{ fontSize: 12, color: '#888' }}>preparing doc…</span>}
            </div>
          </div>
        ))}
      </div>

      <h2 style={{ fontSize: 15, fontWeight: 700, marginBottom: 8 }}>All installed voices</h2>
      <div style={{ fontSize: 12, color: '#4b5563', fontFamily: 'monospace', lineHeight: 1.6, maxHeight: 320, overflowY: 'auto', border: '1px solid #e7eaef', borderRadius: 8, padding: 12 }}>
        {voices.map((v) => (
          <div key={`${v.name}-${v.lang}`}>{v.lang} — {v.name}{v.default ? '  (browser default)' : ''}</div>
        ))}
      </div>
    </div>
  )
}
