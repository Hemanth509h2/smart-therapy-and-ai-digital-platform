'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { doc, onSnapshot, updateDoc } from 'firebase/firestore'
import {
  Leaf as LeafIcon, MessageCircle, Eye, Sparkles, Waves, Cloud, Heart,
  Lightbulb, HelpCircle, Pause, Play, ArrowRight, Wind, RotateCcw, Volume2,
  Sun, Trees, Sunset, Moon, type LucideIcon,
} from 'lucide-react'
import { db } from '@/lib/firestore'
import { logModuleEvent } from '@/lib/sessionEvents'
import { staadSpeak, type VoiceLanguage } from '@/lib/voice/staadVoice'
import { useVoiceLanguage } from '@/lib/voice/useVoiceLanguage'
import VoiceLanguageToggle from '@/components/modules/VoiceLanguageToggle'
import {
  RiverScene, RIVER_SCENES, DEFAULT_RIVER_SCENE, isRiverScene, riverSceneMeta, type RiverSceneId,
} from './DefusionRiverScenes'

/* ---------------------------------------------------------------------------
   Scenery. The backdrop is one of five animated SVG landscapes (meadow, forest,
   sunset, autumn, night) from DefusionRiverScenes. The therapist picks it and
   it syncs as moduleState.drScene, so both screens show the same river.
--------------------------------------------------------------------------- */
const SCENE_ICONS: Record<RiverSceneId, LucideIcon> = {
  meadow: Sun, forest: Trees, sunset: Sunset, autumn: LeafIcon, night: Moon,
}

/* ---------------------------------------------------------------------------
   Palette — nature greens on white cards, dark ink on every pale surface.
   The stage canvas is WHITE and the river artwork is bright, so nothing here
   is ever light-on-light: white text appears only on the saturated green
   fills (the CTA pill and the leaf bodies).
--------------------------------------------------------------------------- */
const GREEN = '#1F7A44'       // solid fills — the only place white text appears
const HEAD = '#15803D'        // card headings
const INK = '#1f3b2c'         // body copy on pale surfaces
const INK_SOFT = '#33413a'    // inactive instruction rows
const MUTED = '#6b7a72'       // helper copy
const BORDER = '#e7eaef'
const MINT = '#EFF8F1'
const MINT_LINE = 'rgba(31,122,68,0.22)'
const AMBER_BG = '#FDF7E7'
const AMBER_LINE = '#F0E0B4'
const AMBER_INK = '#7A5F16'
const CARD_SHADOW = '0 6px 20px rgba(20,45,32,0.16)'

const MAX_CHARS = 120

interface DefusionRiverProps {
  sessionId: string
  role: 'therapist' | 'client'
  isLocked: boolean
}

/* `floating` is what separates "placed on the leaf" from "released down the
   river". Placing used to start the animation immediately, so the thought was
   already sailing away before it had been read aloud — the whole point of the
   first two steps. A placed leaf now waits, full size and still, until Next
   Step releases it. `lane` is its horizontal position, kept so the leaf tracks
   straight down the river instead of jumping sideways when it starts moving. */
interface Leaf { id: string; text: string; posX: number; posY: number; floating?: boolean; lane?: number }

const STEPS = [
  'Read the thought on the leaf',
  'Say: "I am having the thought that…"',
  'Now just watch it float away',
]

/* Spoken guidance, one line per step in each voice language. The thought itself
   is read as typed — it is the client's own words, so it is never translated. */
const VOICE_LINES: Record<VoiceLanguage, { steps: [string, string, string]; release: string }> = {
  'en-IN': {
    steps: [
      'Read the thought on the leaf.',
      'Say: I am having the thought that,',
      'Now just watch it float away.',
    ],
    release: 'Let it go. You are in control.',
  },
  'hi-IN': {
    steps: [
      'पत्ते पर लिखे विचार को पढ़ो।',
      'कहो: मेरे मन में यह विचार आ रहा है कि,',
      'अब बस इसे बहते हुए देखो।',
    ],
    release: 'इसे जाने दो। तुम नियंत्रण में हो।',
  },
  'te-IN': {
    steps: [
      'ఆకుపై ఉన్న ఆలోచనను చదవండి.',
      'ఇలా చెప్పండి: నాకు ఈ ఆలోచన వస్తోంది,',
      'ఇప్పుడు అది తేలిపోతూ వెళ్ళడం చూడండి.',
    ],
    release: 'దాన్ని వదిలేయండి. మీరు నియంత్రణలో ఉన్నారు.',
  },
}

/* Short labels for the bottom switcher — the same three `drStep` values, named
   the way the mockup names them. */
const STEP_TABS = [
  { label: '1. Write & Place', Icon: LeafIcon },
  { label: '2. Watch it Float', Icon: Waves },
  { label: '3. Let it Go', Icon: Cloud },
]

/* Icon + tint per instruction row, matching the mockup's leaf / speech bubble
   / eye trio. */
const STEP_ICONS = [
  { Icon: LeafIcon, tint: '#2F8F4E' },
  { Icon: MessageCircle, tint: '#7C5CD6' },
  { Icon: Eye, tint: '#E8871E' },
]

// isLocked is accepted for registry parity; the client has nothing to operate here.
export default function DefusionRiver({ sessionId, role }: DefusionRiverProps) {
  const isT = role === 'therapist'

  const [thought, setThought] = useState('')
  const [leaves, setLeaves] = useState<Leaf[]>([])
  const [paused, setPaused] = useState(false)
  const [step, setStep] = useState(0)
  const [input, setInput] = useState('')
  const [scene, setScene] = useState<RiverSceneId>(DEFAULT_RIVER_SCENE)
  const sceneInfo = riverSceneMeta(scene)
  const leafPal = sceneInfo.leaf

  /* Local-only, never synced: the mockup's "Help & Tips" popover. */
  const [showTips, setShowTips] = useState(false)

  const voiceLanguage = useVoiceLanguage(sessionId)
  const voiceLangRef = useRef(voiceLanguage)
  voiceLangRef.current = voiceLanguage
  /* Flipped by the first snapshot. Speech only reacts to CHANGES after that, so
     joining mid-exercise doesn't replay a step that was already spoken. */
  const [loaded, setLoaded] = useState(false)

  const write = useCallback(async (d: Record<string, unknown>) => {
    try { await updateDoc(doc(db, 'liveSessions', sessionId), { ...d, 'timestamps.updatedAt': new Date().toISOString() }) } catch {}
  }, [sessionId])

  useEffect(() => {
    const unsub = onSnapshot(doc(db, 'liveSessions', sessionId), (snap) => {
      if (!snap.exists()) return
      const s = snap.data().moduleState || {}
      if (typeof s.drThought === 'string') setThought(s.drThought)
      if (Array.isArray(s.drLeaves)) setLeaves(s.drLeaves)
      if (typeof s.drPaused === 'boolean') setPaused(s.drPaused)
      if (typeof s.drStep === 'number') setStep(s.drStep)
      if (isRiverScene(s.drScene)) setScene(s.drScene)
      setLoaded(true)
    })
    return () => unsub()
  }, [sessionId])

  const placeLeaf = useCallback((txt?: string) => {
    if (!isT) return
    const t = (txt ?? input).trim()
    if (!t) return
    const leaf: Leaf = {
      id: `dr${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text: t, posX: 0, posY: 20 + Math.random() * 50,
      floating: false,
      // Lanes stay near the middle third: the river narrows toward the horizon,
      // so a leaf starting at the edge would drift outside the water.
      lane: 38 + Math.random() * 24,
    }
    write({ 'moduleState.drThought': t, 'moduleState.drLeaves': [...leaves, leaf] })
    logModuleEvent(sessionId, {
      module: 'defusion-river',
      type: 'thought_defused',
      detail: `Practiced defusing the thought: "${t}"`,
    })
    if (!txt) setInput('')
  }, [isT, input, leaves, write, sessionId])

  const releaseAll = useCallback(() => { if (isT) write({ 'moduleState.drLeaves': [] }) }, [isT, write])
  const pickScene = useCallback((id: RiverSceneId) => {
    if (!isT) return
    setScene(id) // instant locally; the snapshot confirms it
    write({ 'moduleState.drScene': id })
  }, [isT, write])
  const togglePause = useCallback(() => { if (isT) write({ 'moduleState.drPaused': !paused }) }, [isT, paused, write])
  /* Next Step both advances the instruction AND releases any leaf still
     waiting at the near bank — that is the moment the thought is let go. */
  const advance = useCallback(() => {
    if (!isT) return
    const released = leaves.map(l => (l.floating ? l : { ...l, floating: true }))
    const anyReleased = released.some((l, i) => l.floating !== leaves[i].floating)
    write({
      'moduleState.drStep': (step + 1) % STEPS.length,
      ...(anyReleased ? { 'moduleState.drLeaves': released } : {}),
    })
  }, [isT, step, leaves, write])

  /* Spoken on both browsers, like the other modules' guidance — the child hears
     the prompt in the session's voice language. */
  const speakStep = useCallback((n: number, text = thought) => {
    const lang = voiceLangRef.current
    const line = VOICE_LINES[lang].steps[n] ?? ''
    staadSpeak({ text: line, language: lang, type: 'instruction' })
    // Steps 1 and 2 are about the thought itself, so it's read after the prompt
    // as its own line (queued behind it). The thought is typed by the therapist
    // and is often English in a Hindi/Telugu session; spoken separately,
    // staadVoice gives it the voice for its own script instead of having the
    // Hindi/Telugu voice mispronounce it as part of one mixed sentence.
    if (n <= 1 && text) staadSpeak({ text, language: lang, type: 'instruction' })
  }, [thought])

  const spokenStepRef = useRef<number | null>(null)
  useEffect(() => {
    if (!loaded) return
    if (spokenStepRef.current === null) { spokenStepRef.current = step; return }
    if (spokenStepRef.current === step) return
    spokenStepRef.current = step
    speakStep(step)
  }, [loaded, step, speakStep])

  // A newly placed leaf is read aloud as soon as it lands; clearing the river
  // gets the "let it go" line.
  const seenLeafRef = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (!loaded) return
    const newest = leaves.length ? leaves[leaves.length - 1].id : null
    if (seenLeafRef.current === undefined) { seenLeafRef.current = newest; return }
    if (seenLeafRef.current === newest) return
    const hadLeaf = seenLeafRef.current !== null
    seenLeafRef.current = newest
    if (newest) {
      const leaf = leaves[leaves.length - 1]
      if (!leaf.floating) speakStep(0, leaf.text)
    } else if (hadLeaf) {
      const lang = voiceLangRef.current
      staadSpeak({ text: VOICE_LINES[lang].release, language: lang, type: 'praise' })
    }
  }, [loaded, leaves, speakStep])

  const canSubmit = isT && !!input.trim()
  const nextStep = (step + 1) % STEPS.length

  return (
    /* Root fills the stage and never scrolls itself — ModuleStage's body is
       overflow:hidden and expects `height:100%` plus an internal flex:1 region. */
    <div style={{
      height: '100%', minHeight: 0, maxWidth: '100%',
      display: 'flex', flexDirection: 'column', gap: 10,
      fontFamily: '"DM Sans", sans-serif',
    }}>
      <style>{`
        /* The river runs AWAY from the viewer, so a released leaf travels up
           the frame toward the horizon, shrinking with distance and fading out
           as it goes — it used to slide flat across the screen from left to
           right, which read as a conveyor belt rather than a current.
           --lane / --dur are set per leaf. */
        @keyframes dr-flow {
          0%   { top: 92%; transform: translate(-50%,-50%) scale(1);    opacity: 0 }
          9%   { top: 87%; transform: translate(-50%,-50%) scale(0.95); opacity: 1 }
          78%  { opacity: 1 }
          100% { top: 46%; transform: translate(-50%,-50%) scale(0.24); opacity: 0 }
        }
        @keyframes dr-bob { 0%,100%{transform:translateY(0) rotate(-2deg)} 50%{transform:translateY(-6px) rotate(2deg)} }
        @keyframes dr-ripple { 0%,100%{opacity:0.3} 50%{opacity:0.6} }
        @keyframes dr-breathe { 0%,100%{transform:scale(1);opacity:0.5} 50%{transform:scale(1.25);opacity:0.9} }
        /* Flowing water. The current runs away from the viewer, so the streaks
           scroll UP the frame (the same way the leaves travel) while the
           surface ripples drift sideways. */
        @keyframes dr-current { from { background-position: 0 0, 0 0 } to { background-position: 0 -120px, 0 -60px } }
        @keyframes dr-drift { from { transform: translateX(0) } to { transform: translateX(-50%) } }
        @keyframes dr-drift-r { from { transform: translateX(-50%) } to { transform: translateX(0) } }
        @keyframes dr-glint { 0%,100%{opacity:0;transform:scale(0.6)} 50%{opacity:0.9;transform:scale(1)} }
        @keyframes dr-twinkle { 0%,100%{opacity:0.25;transform:scale(0.8)} 50%{opacity:1;transform:scale(1.15)} }
        .dr-input::placeholder { color: #93a29a; }
        .dr-input:focus { border-color: ${GREEN}; box-shadow: 0 0 0 3px rgba(31,122,68,0.14); }
        .dr-cta:not(:disabled):hover { background: #1a6b3b; }
        .dr-ghost:hover { border-color: ${GREEN}; color: ${GREEN}; }
        .dr-link:hover { color: ${GREEN}; text-decoration: underline; }
        .dr-scene:hover { transform: scale(1.12) !important; }
      `}</style>

      {/* ---- Three-step instruction list ----
          No hero title: ModuleStage already prints "Defusion River" and the
          category line directly above this body. */}
      <div style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
        {STEPS.map((s, i) => {
          const active = step === i
          const { Icon, tint } = STEP_ICONS[i]
          return (
            <div key={i} style={{
              display: 'flex', alignItems: 'center', gap: 11,
              padding: '7px 13px', borderRadius: 12,
              background: active ? MINT : 'transparent',
              border: `1px solid ${active ? MINT_LINE : 'transparent'}`,
              transition: 'background .2s, border-color .2s',
            }}>
              <Icon size={17} color={tint} strokeWidth={2.1} style={{ flexShrink: 0 }} />
              <span style={{
                fontSize: 18, lineHeight: 1.35,
                fontWeight: active ? 700 : 500,
                color: active ? HEAD : INK_SOFT,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
                {i + 1}. {s}{step === 1 && i === 1 && thought ? ` “${thought}”` : ''}
              </span>
              {active && (
                <button
                  onClick={() => speakStep(i)}
                  aria-label="Read this step aloud"
                  title="Read aloud"
                  style={{
                    marginLeft: 'auto', flexShrink: 0, width: 32, height: 32, borderRadius: '50%',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    border: `1px solid ${MINT_LINE}`, background: '#ffffff', cursor: 'pointer',
                  }}
                >
                  <Volume2 size={16} color={GREEN} strokeWidth={2.2} />
                </button>
              )}
            </div>
          )
        })}
      </div>

      {/* ---- The river scene: full-bleed artwork with cards composed over it ---- */}
      <div style={{
        flex: 1, minHeight: 0, position: 'relative',
        borderRadius: 20, overflow: 'hidden',
        border: `1px solid ${BORDER}`,
        /* Solid colour shows only while the SVG paints. */
        backgroundColor: sceneInfo.fallback,
        transition: 'background-color .6s',
      }}>

        {/* ===== Scenery: animated landscape behind everything ===== */}
        <div aria-hidden style={{ position: 'absolute', inset: 0, zIndex: 0, pointerEvents: 'none' }}>
          <RiverScene scene={scene} />
        </div>

        {/* ===== Water layer: ripples, drifting leaves, sparkles. Sits behind
            every card so a leaf can float the full width of the scene. ===== */}
        <div aria-hidden style={{ position: 'absolute', inset: 0, zIndex: 0, pointerEvents: 'none', overflow: 'hidden' }}>
          {/* Moving water: a receding band of streaks flowing toward the
              horizon, trapezoid-clipped to the river's narrowing banks. */}
          <div style={{
            position: 'absolute', left: 0, right: 0, top: '44%', bottom: 0,
            clipPath: 'polygon(36% 0, 64% 0, 100% 100%, 0 100%)',
            WebkitMaskImage: 'linear-gradient(180deg, transparent 0%, #000 30%)',
            maskImage: 'linear-gradient(180deg, transparent 0%, #000 30%)',
            background: [
              'repeating-linear-gradient(180deg, rgba(255,255,255,0) 0 26px, rgba(255,255,255,0.22) 26px 29px, rgba(255,255,255,0) 29px 40px)',
              'repeating-linear-gradient(172deg, rgba(120,200,240,0) 0 14px, rgba(255,255,255,0.12) 14px 16px)',
            ].join(', '),
            animation: 'dr-current 4s linear infinite',
            animationPlayState: paused ? 'paused' : 'running',
          }} />

          {/* ripple lines across the water band, drifting with the surface */}
          {[58, 68, 78, 88].map((top, i) => (
            <div key={i} style={{
              position: 'absolute', top: `${top}%`, left: 0, width: '200%', height: 20,
              animation: `${i % 2 ? 'dr-drift-r' : 'dr-drift'} ${14 + i * 4}s linear infinite`,
              animationPlayState: paused ? 'paused' : 'running',
            }}>
              <svg width="100%" height="20" preserveAspectRatio="none" viewBox="0 0 1600 20"
                style={{ display: 'block', animation: `dr-ripple ${3 + i}s ease-in-out infinite` }}>
                <path d="M0,10 Q50,3 100,10 T200,10 T300,10 T400,10 T500,10 T600,10 T700,10 T800,10 T900,10 T1000,10 T1100,10 T1200,10 T1300,10 T1400,10 T1500,10 T1600,10" fill="none" stroke="rgba(255,255,255,0.5)" strokeWidth="1.6" />
              </svg>
            </div>
          ))}

          {/* sun glints catching the current */}
          {[
            { l: 30, t: 72, d: '0s' }, { l: 62, t: 64, d: '1.3s' }, { l: 46, t: 84, d: '2.1s' },
            { l: 72, t: 90, d: '0.6s' }, { l: 22, t: 92, d: '1.8s' }, { l: 54, t: 56, d: '2.7s' },
          ].map((g, k) => (
            <span key={k} style={{
              position: 'absolute', left: `${g.l}%`, top: `${g.t}%`, width: 16, height: 3, borderRadius: 2,
              background: sceneInfo.glint, boxShadow: `0 0 6px ${sceneInfo.glint}`,
              animation: 'dr-glint 3.2s ease-in-out infinite', animationDelay: g.d,
              animationPlayState: paused ? 'paused' : 'running',
            }} />
          ))}

          {leaves.map((leaf, idx) => {
            const focus = idx === leaves.length - 1
            /* Full size, matching the delivered leaf art's 185x120 proportion.
               The old leaf was 170x104 for the focused one and 92x56 otherwise —
               far too small to read a thought on, which is the whole exercise.
               Distance is now conveyed by the animation's scale, not by drawing
               some leaves permanently tiny. */
            const w = focus ? 300 : 224
            const h = Math.round(w / 1.54)
            const lane = leaf.lane ?? 50
            const dur = 16 + (idx % 3) * 3

            return (
              <div
                key={leaf.id}
                style={leaf.floating
                  ? {
                      position: 'absolute', left: `${lane}%`, top: '92%',
                      transform: 'translate(-50%,-50%)',
                      animation: `dr-flow ${dur}s linear forwards`,
                      animationDelay: `${idx * 0.4}s`,
                      // Pausing must FREEZE the leaf where it is. This used to be
                      // `animation: none`, which tore the animation off the
                      // element: the leaf snapped back to its start position and
                      // replayed from the top on resume. play-state holds the
                      // current frame and carries on from it.
                      animationPlayState: paused ? 'paused' : 'running',
                    }
                  : {
                      // Placed but not yet released: waiting at the near bank.
                      position: 'absolute', left: `${lane}%`, top: '86%',
                      transform: 'translate(-50%,-50%)',
                    }}
              >
                <div style={{
                  animation: 'dr-bob 3s ease-in-out infinite',
                  animationPlayState: paused ? 'paused' : 'running',
                  position: 'relative', width: w, height: h,
                }}>
                  {/* ripple rings the leaf sits inside */}
                  <svg width={w * 1.3} height={h * 0.9} viewBox="0 0 190 62" style={{ position: 'absolute', left: w * -0.15, top: h * 0.56, opacity: 0.7 }}>
                    <ellipse cx="95" cy="31" rx="88" ry="24" fill="none" stroke="rgba(255,255,255,0.55)" strokeWidth="1.6" />
                    <ellipse cx="95" cy="31" rx="66" ry="17" fill="none" stroke="rgba(255,255,255,0.45)" strokeWidth="1.4" />
                    <ellipse cx="95" cy="31" rx="44" ry="11" fill="none" stroke="rgba(255,255,255,0.35)" strokeWidth="1.2" />
                  </svg>

                  {/* Leaf drawn to the delivered art's silhouette and palette:
                      a broad blade with a pale rib and veins. */}
                  <svg width={w} height={h} viewBox="0 0 185 120" style={{ position: 'absolute', inset: 0, filter: 'drop-shadow(0 6px 12px rgba(20,60,40,0.30))' }}>
                    <defs>
                      <linearGradient id={`dr-lg-${leaf.id}`} x1="0.1" y1="0" x2="0.75" y2="1">
                        <stop offset="0%" stopColor={leafPal.light} />
                        <stop offset="55%" stopColor={leafPal.mid} />
                        <stop offset="100%" stopColor={leafPal.dark} />
                      </linearGradient>
                    </defs>
                    <path
                      d="M12,74 C18,34 60,8 108,8 C146,8 172,26 178,50 C170,88 128,112 82,112 C46,112 18,98 12,74 Z"
                      fill={`url(#dr-lg-${leaf.id})`} stroke={leafPal.stroke} strokeWidth="2.2"
                    />
                    <path d="M16,76 C60,66 128,40 176,50" stroke="rgba(255,255,255,0.62)" strokeWidth="2.6" fill="none" strokeLinecap="round" />
                    <g stroke="rgba(255,255,255,0.34)" strokeWidth="1.7" fill="none" strokeLinecap="round">
                      <path d="M52,71 C62,54 74,40 86,30" /><path d="M84,63 C94,48 108,34 120,26" />
                      <path d="M116,55 C126,44 140,34 152,30" /><path d="M60,84 C74,78 92,68 104,58" />
                      <path d="M96,92 C112,84 130,72 144,62" />
                    </g>
                  </svg>

                  {/* The thought itself. Dark ink with a light halo: the blade is
                      a bright yellow-green, so white type would disappear on it. */}
                  <div style={{
                    position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
                    fontSize: focus ? 22 : 17, fontWeight: 800, color: leafPal.ink, textAlign: 'center',
                    padding: `0 ${Math.round(w * 0.17)}px`, lineHeight: 1.2,
                    textShadow: '0 1px 0 rgba(255,255,255,0.65), 0 0 10px rgba(255,255,255,0.5)',
                    wordBreak: 'break-word',
                  }}>
                    {leaf.text.length > 42 ? leaf.text.slice(0, 42) + '…' : leaf.text}
                  </div>

                  {/* sparkles around the focused leaf */}
                  {focus && [
                    { left: -14, top: 10, s: 10, d: '0s' },
                    { left: -4, top: h - 26, s: 8, d: '0.7s' },
                    { left: w + 2, top: 18, s: 9, d: '1.1s' },
                    { left: w - 22, top: -12, s: 8, d: '1.6s' },
                  ].map((sp, k) => (
                    <div key={k} style={{
                      position: 'absolute', left: sp.left, top: sp.top, width: sp.s, height: sp.s,
                      background: '#FFD766', borderRadius: 2,
                      transform: 'rotate(45deg)', animation: `dr-twinkle 2.4s ease-in-out infinite`,
                      animationDelay: sp.d, boxShadow: '0 0 6px rgba(255,215,102,0.9)',
                      animationPlayState: paused ? 'paused' : 'running',
                    }} />
                  ))}
                </div>
              </div>
            )
          })}
        </div>

        {/* ===== Card layer ===== */}
        <div style={{
          position: 'relative', zIndex: 1, height: '100%', minHeight: 0,
          display: 'flex', flexDirection: 'column', gap: 10, padding: 14,
        }}>
          {/* The client sees just the river and the guidance above it: the
              composer, the explainer cards and every control are the
              therapist's, so none of it is drawn on the client's screen. */}
          {isT ? (
          <div style={{ flex: 1, minHeight: 0, display: 'flex', alignItems: 'flex-start', gap: 12 }}>

            {/* ---- LEFT: compose a thought ---- */}
            <div style={{
              flex: '0 1 272px', minWidth: 0, maxHeight: '100%',
              /* `overflow` stays VISIBLE here. The badge below is positioned at
                 top:-20 to straddle this card's edge, and an overflow of auto or
                 hidden on the same element clips exactly that overhang — which
                 is why the leaf icon was sliced in half. The scrolling lives on
                 the inner wrapper instead. */
              position: 'relative', marginTop: 16, display: 'flex', flexDirection: 'column',
              background: '#ffffff', border: `1px solid ${BORDER}`, borderRadius: 18,
              padding: '22px 16px 14px', boxShadow: CARD_SHADOW,
            }}>
              {/* leaf badge straddling the card's top edge */}
              <div aria-hidden style={{
                position: 'absolute', top: -20, left: '50%', transform: 'translateX(-50%)',
                width: 42, height: 42, borderRadius: '50%',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                background: `radial-gradient(circle at 50% 40%, #ffffff 0%, ${MINT} 100%)`,
                border: `1px solid ${MINT_LINE}`, boxShadow: '0 3px 10px rgba(20,45,32,0.14)',
              }}>
                <LeafIcon size={21} color={GREEN} strokeWidth={2.1} />
              </div>

              {/* Scroll container: keeps the card's own box unclipped. */}
              <div style={{ minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>

              <div style={{
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                fontSize: 20, fontWeight: 800, color: HEAD, letterSpacing: -0.2, marginBottom: 10,
              }}>
                Enter your thought
                <Sparkles size={15} color="#E8B23C" strokeWidth={2.2} />
              </div>

              {isT && (
                <>
                  <div style={{ position: 'relative' }}>
                    <textarea
                      className="dr-input"
                      value={input}
                      onChange={e => setInput(e.target.value.slice(0, MAX_CHARS))}
                      onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); placeLeaf() } }}
                      placeholder="Type your thought here…"
                      maxLength={MAX_CHARS}
                      style={{
                        width: '100%', boxSizing: 'border-box', minHeight: 76,
                        background: '#ffffff', border: `1px solid ${BORDER}`, borderRadius: 14,
                        padding: '11px 12px 24px', fontSize: 17, lineHeight: 1.35, color: INK,
                        resize: 'none', outline: 'none', fontFamily: '"DM Sans", sans-serif',
                        transition: 'border-color .15s, box-shadow .15s',
                      }}
                    />
                    <span style={{
                      position: 'absolute', right: 11, bottom: 9, fontSize: 14, fontWeight: 600,
                      color: input.length >= MAX_CHARS ? '#B4632A' : MUTED, pointerEvents: 'none',
                    }}>
                      {input.length} / {MAX_CHARS}
                    </span>
                  </div>

                  <button
                    className="dr-cta"
                    onClick={() => placeLeaf()}
                    disabled={!canSubmit}
                    style={{
                      width: '100%', marginTop: 10,
                      display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 9,
                      padding: '12px 18px', borderRadius: 14, border: 'none',
                      background: GREEN, color: '#ffffff', fontSize: 18.5, fontWeight: 700,
                      fontFamily: '"DM Sans", sans-serif',
                      cursor: canSubmit ? 'pointer' : 'default',
                      opacity: canSubmit ? 1 : 0.5,
                      boxShadow: '0 6px 16px rgba(31,122,68,0.28)',
                      transition: 'background .15s, opacity .15s',
                    }}
                  >
                    <LeafIcon size={17} color="#ffffff" strokeWidth={2.2} />
                    Place on Leaf
                  </button>

                  {/* Keeps the original "duplicate thought" action reachable. */}
                  {!!thought && (
                    <button
                      className="dr-link"
                      onClick={() => placeLeaf(thought)}
                      style={{
                        width: '100%', marginTop: 7, padding: 0, border: 'none', background: 'none',
                        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                        fontSize: 15.5, fontWeight: 600, color: MUTED, cursor: 'pointer',
                        fontFamily: '"DM Sans", sans-serif',
                      }}
                    >
                      <RotateCcw size={12} strokeWidth={2.2} />
                      Place the last thought again
                    </button>
                  )}
                </>
              )}

              <div style={{
                marginTop: 12, display: 'flex', alignItems: 'center', gap: 8,
                background: AMBER_BG, border: `1px solid ${AMBER_LINE}`, borderRadius: 12,
                padding: '9px 11px',
              }}>
                <Lightbulb size={15} color="#D89B1E" strokeWidth={2.2} style={{ flexShrink: 0 }} />
                <span style={{ fontSize: 15.5, fontWeight: 600, lineHeight: 1.35, color: AMBER_INK }}>
                  It&apos;s okay to have thoughts. You are doing great!
                </span>
              </div>
              </div>
            </div>

            {/* ---- What happens next ---- */}
            <div style={{
              flex: '0 1 208px', minWidth: 0, maxHeight: '100%', overflowY: 'auto', marginTop: 34,
              background: '#ffffff', border: `1px solid ${BORDER}`, borderRadius: 16,
              padding: '13px 14px', boxShadow: CARD_SHADOW,
            }}>
              <div style={{ fontSize: 17.5, fontWeight: 800, color: HEAD, marginBottom: 9 }}>
                Your thought will
              </div>
              {[
                { Icon: LeafIcon, tint: '#2F8F4E', text: 'Be placed on a leaf' },
                { Icon: Waves, tint: '#2F8F4E', text: 'Float down the river' },
                { Icon: Cloud, tint: '#6b7a72', text: 'Drift away and fade' },
              ].map(({ Icon, tint, text }) => (
                <div key={text} style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 7 }}>
                  <Icon size={15} color={tint} strokeWidth={2.1} style={{ flexShrink: 0 }} />
                  <span style={{ fontSize: 16.5, lineHeight: 1.3, color: INK }}>{text}</span>
                </div>
              ))}
              <div style={{ height: 1, background: BORDER, margin: '11px 0 9px' }} />
              <div style={{ fontSize: 16.5, fontWeight: 600, lineHeight: 1.45, color: HEAD }}>
                You can let it go.
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 16.5, fontWeight: 600, color: HEAD }}>
                You are in control.
                <Heart size={13} color="#E8646E" fill="#E8646E" strokeWidth={0} />
              </div>
            </div>

            <div style={{ flex: 1, minWidth: 8 }} />

            {/* ---- RIGHT: watch it float ---- */}
            <div style={{
              flex: '0 1 172px', minWidth: 0, alignSelf: 'center', maxHeight: '100%', overflowY: 'auto',
              background: '#ffffff', border: `1px solid ${BORDER}`, borderRadius: 16,
              padding: '14px 14px 15px', boxShadow: CARD_SHADOW, textAlign: 'center',
            }}>
              <LeafIcon size={18} color={GREEN} strokeWidth={2.1} />
              <div style={{ fontSize: 17, fontWeight: 800, color: HEAD, margin: '4px 0 8px', lineHeight: 1.25 }}>
                Watch it float…
              </div>
              <div style={{ fontSize: 16.5, lineHeight: 1.5, color: INK }}>
                Let your thought float down the river. You don&apos;t have to hold on to it.
              </div>
            </div>
          </div>
          ) : (
            <div style={{ flex: 1 }} />
          )}

          {/* ---- Bottom bar: helpers · step switcher · progression ---- */}
          {isT && (
          <div style={{ flexShrink: 0, position: 'relative', display: 'flex', alignItems: 'center', gap: 10 }}>

            {/* Tips popover — local state only, never synced. */}
            {showTips && (
              <div style={{
                position: 'absolute', bottom: 'calc(100% + 8px)', left: 0, width: 292, zIndex: 3,
                background: '#ffffff', border: `1px solid ${BORDER}`, borderRadius: 16,
                padding: '13px 15px', boxShadow: CARD_SHADOW,
              }}>
                <div style={{ fontSize: 16.5, fontWeight: 800, color: HEAD, marginBottom: 7 }}>Help &amp; Tips</div>
                {[
                  'Say the thought out loud, slowly: “I am having the thought that…”',
                  'Notice the thought as an object on the water, not as a fact.',
                  'Pause the river any time you want to sit with one leaf.',
                  'Release when you are ready — nothing is lost by letting go.',
                ].map(t => (
                  <div key={t} style={{ display: 'flex', gap: 8, marginBottom: 6 }}>
                    <span style={{ width: 5, height: 5, borderRadius: '50%', background: GREEN, flexShrink: 0, marginTop: 6 }} />
                    <span style={{ fontSize: 16, lineHeight: 1.4, color: INK }}>{t}</span>
                  </div>
                ))}
              </div>
            )}

            {/* LEFT group */}
            <div style={{ flex: 1, minWidth: 0, display: 'flex', gap: 8 }}>
              <button className="dr-ghost" onClick={() => setShowTips(v => !v)} style={{ ...btnStyle, background: showTips ? MINT : '#ffffff' }}>
                <HelpCircle size={15} strokeWidth={2.1} />
                Help &amp; Tips
              </button>
              {isT && (
                <button className="dr-ghost" onClick={togglePause} style={btnStyle}>
                  {paused ? <Play size={15} strokeWidth={2.2} /> : <Pause size={15} strokeWidth={2.2} />}
                  {paused ? 'Resume River' : 'Pause River'}
                </button>
              )}
              {/* The shared toggle is styled for a dark surface, so it gets a
                  dark pill of its own here on the bright river art. */}
              <div style={{
                display: 'flex', alignItems: 'center', padding: '6px 10px', borderRadius: 999,
                background: 'rgba(20,45,32,0.82)', boxShadow: CARD_SHADOW,
              }}>
                <VoiceLanguageToggle sessionId={sessionId} language={voiceLanguage} />
              </div>
            </div>

            {/* CENTRE: the three drStep values. Only the *next* segment is
                actionable, and it fires the same `advance()` the arrow does —
                no new progression path. */}
            <div style={{
              flexShrink: 0, display: 'flex', gap: 4, padding: 4,
              background: 'rgba(255,255,255,0.92)', border: `1px solid ${BORDER}`,
              borderRadius: 16, boxShadow: CARD_SHADOW,
            }}>
              {STEP_TABS.map(({ label, Icon }, i) => {
                const active = step === i
                const actionable = isT && i === nextStep
                return (
                  <button
                    key={label}
                    onClick={actionable ? advance : undefined}
                    aria-current={active ? 'step' : undefined}
                    aria-disabled={!actionable}
                    style={{
                      display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2,
                      padding: '6px 14px', borderRadius: 12,
                      border: `1.5px solid ${active ? GREEN : 'transparent'}`,
                      background: active ? MINT : 'transparent',
                      color: active ? HEAD : MUTED,
                      fontSize: 15.5, fontWeight: active ? 700 : 600,
                      fontFamily: '"DM Sans", sans-serif',
                      cursor: actionable ? 'pointer' : 'default',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <Icon size={15} color={active ? GREEN : MUTED} strokeWidth={2.1} />
                    {label}
                  </button>
                )
              })}
            </div>

            {/* RIGHT group */}
            <div style={{ flex: 1, minWidth: 0, display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              {isT && (
                <>
                  <button className="dr-ghost" onClick={releaseAll} style={btnStyle}>
                    <Wind size={15} strokeWidth={2.1} />
                    Release
                  </button>
                  <button
                    className="dr-cta"
                    onClick={advance}
                    style={{
                      ...btnStyle, border: 'none', background: GREEN, color: '#ffffff',
                      fontWeight: 700, boxShadow: '0 6px 16px rgba(31,122,68,0.28)',
                    }}
                  >
                    Next step
                    <ArrowRight size={15} color="#ffffff" strokeWidth={2.3} />
                  </button>
                </>
              )}
            </div>
          </div>
          )}
        </div>

        {/* Scene picker — therapist only; the client just sees the result. */}
        {isT && (
          <div
            role="radiogroup"
            aria-label="River scene"
            style={{
              position: 'absolute', top: 12, right: 12, zIndex: 2,
              display: 'flex', alignItems: 'center', gap: 6,
              padding: '6px 8px 6px 12px', borderRadius: 999,
              background: 'rgba(255,255,255,0.92)', border: `1px solid ${BORDER}`,
              boxShadow: CARD_SHADOW, backdropFilter: 'blur(6px)',
            }}
          >
            <span style={{ fontSize: 14, fontWeight: 700, color: HEAD, marginRight: 2 }}>Scene</span>
            {RIVER_SCENES.map(sc => {
              const on = sc.id === scene
              const Icon = SCENE_ICONS[sc.id]
              return (
                <button
                  key={sc.id}
                  role="radio"
                  aria-checked={on}
                  aria-label={sc.label}
                  title={sc.label}
                  onClick={() => pickScene(sc.id)}
                  className="dr-scene"
                  style={{
                    width: 34, height: 34, borderRadius: '50%', padding: 0, cursor: 'pointer',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    background: sc.swatch,
                    border: '2px solid #ffffff',
                    boxShadow: on ? `0 0 0 2.5px ${GREEN}, 0 3px 8px rgba(0,0,0,0.2)` : '0 1px 4px rgba(0,0,0,0.2)',
                    transform: on ? 'scale(1.08)' : 'scale(1)',
                    transition: 'transform .15s, box-shadow .15s',
                  }}
                >
                  <Icon size={15} color="#ffffff" strokeWidth={2.4} style={{ filter: 'drop-shadow(0 1px 1.5px rgba(0,0,0,0.55))' }} />
                </button>
              )
            })}
          </div>
        )}

        {/* Empty state — dark copy inside a near-opaque pill, never bare text
            over the artwork. */}
        {leaves.length === 0 && (
          <div style={{
            position: 'absolute', left: '50%', top: '62%', transform: 'translate(-50%,-50%)', zIndex: 0,
            padding: '9px 18px', borderRadius: 999,
            background: 'rgba(255,255,255,0.92)', border: `1px solid ${BORDER}`,
            boxShadow: CARD_SHADOW, fontSize: 16.5, fontWeight: 600, color: MUTED, whiteSpace: 'nowrap',
          }}>
            {isT ? 'Place a thought on a leaf' : 'Watching the river…'}
          </div>
        )}
      </div>
    </div>
  )
}

const btnStyle: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 7,
  padding: '10px 15px', borderRadius: 14, border: `1px solid ${BORDER}`,
  background: '#ffffff', color: '#244a35', fontSize: 16.5, fontWeight: 600,
  cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: '"DM Sans", sans-serif',
  boxShadow: CARD_SHADOW, transition: 'border-color .15s, color .15s, background .15s',
}
