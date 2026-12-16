'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import dynamic from 'next/dynamic'
import { doc, onSnapshot, updateDoc } from 'firebase/firestore'
import {
  Leaf as LeafIcon, MessageCircle, Eye, Sparkles, Waves, Cloud, Heart,
  Lightbulb, HelpCircle, Pause, Play, ArrowRight, Wind, RotateCcw, Volume2,
  Sailboat, Balloon, VolumeX, Mic, Box, Image as ImageIcon, type LucideIcon,
} from 'lucide-react'
import { db } from '@/lib/firestore'
import { logModuleEvent } from '@/lib/sessionEvents'
import { staadSpeak, type VoiceLanguage } from '@/lib/voice/staadVoice'
import { useVoiceLanguage } from '@/lib/voice/useVoiceLanguage'
import VoiceLanguageToggle from '@/components/modules/VoiceLanguageToggle'
import { CalmAmbience, readSoundOn, saveSoundOn } from './calmMindSound'
import { useIsModulePreview } from '@/components/session/modulePreviewContext'

/* The realistic 3D scenery (three.js) is a separate chunk, loaded only when it
   will actually be shown; the flat scene below stays as the fallback. */
const CalmWorld3D = dynamic(() => import('./CalmWorld3D'), { ssr: false, loading: () => null })

/* ---------------------------------------------------------------------------
   Art assets. The Background folder name is clean but the file name carries a
   space and a trailing underscore, so the segment is encoded individually —
   encodeURI() would have left the (legal but fragile) raw space in place.
   Same helper shape as WorryVault, the first module redesigned this way.
--------------------------------------------------------------------------- */
const CM_SCENE = `/assets/modules/Background/${encodeURIComponent('Calm mind.webp')}`
/* A still picture of each place, for the "Picture" view and while the 3D world
   loads. The river keeps its painted artwork (with the drawn water on top); the
   others are real photographs of the same kind of place (CC0, from Wikimedia
   Commons: see public/assets/modules/Background/calm-mind/CREDITS.md). */
const SCENE_PICTURE: Partial<Record<string, string>> = {
  forest: '/assets/modules/Background/calm-mind/forest.webp',
  lake: '/assets/modules/Background/calm-mind/lake.webp',
  ocean: '/assets/modules/Background/calm-mind/ocean.webp',
  mountains: '/assets/modules/Background/calm-mind/mountains.webp',
  sky: '/assets/modules/Background/calm-mind/sky.webp',
  meadow: '/assets/modules/Background/calm-mind/meadow.webp',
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

/* ---------------------------------------------------------------------------
   Places. The same three-step exercise runs in each; only the scenery, the
   thing that carries the thought and the wording change. The therapist picks
   one and it is synced (moduleState.drScene), so both screens show the same
   place. Each place is a real 3D world (CalmWorld3D) where the browser can
   draw one; the flat scenery here (painted art for the river, drawn for the
   rest) is the fallback.
--------------------------------------------------------------------------- */
type SceneId = 'river' | 'forest' | 'lake' | 'ocean' | 'mountains' | 'sky' | 'meadow'
type Carrier = 'leaf' | 'cloud' | 'boat' | 'balloon'

interface Scene {
  id: SceneId
  label: string
  emoji: string
  carrier: Carrier
  CarrierIcon: LucideIcon
  /** Water scenes get ripple rings under the carrier. */
  water: boolean
  /** 'horizon': travels away from the viewer; 'up': rises out of the top. */
  motion: 'horizon' | 'up'
  /** Horizontal range a new thought is placed in (percent). */
  lanes: [number, number]
  background: React.CSSProperties
  text: {
    readStep: string          // instruction step 1
    travel: string            // "Your thought will" line 2
    watch: string             // the right-hand card
    pause: string
    resume: string
    clientEmpty: string
    tip: string
  }
  /** Spoken version of step 1, per voice language. */
  voiceRead: Record<VoiceLanguage, string>
}

const SCENES: Scene[] = [
  {
    id: 'river', label: 'River', emoji: '🍃', carrier: 'leaf', CarrierIcon: LeafIcon,
    water: true, motion: 'horizon', lanes: [38, 62],
    background: {
      /* Gradient underneath is the fallback if the scene image is slow or missing. */
      backgroundColor: '#cfeaf7',
      backgroundImage: `url("${CM_SCENE}"), linear-gradient(180deg, #d8f0fb 0%, #a9dcf2 48%, #6fc0e6 100%)`,
      backgroundSize: 'cover, cover',
      backgroundPosition: 'center center, center center',
      backgroundRepeat: 'no-repeat, no-repeat',
    },
    text: {
      readStep: 'Read the thought on the leaf',
      travel: 'Float down the river',
      watch: 'Let your thought float down the river. You don\u2019t have to hold on to it.',
      pause: 'Pause River', resume: 'Resume River',
      clientEmpty: 'Watching the river…',
      tip: 'Pause the river any time you want to sit with one leaf.',
    },
    voiceRead: {
      'en-IN': 'Read the thought on the leaf.',
      'hi-IN': 'पत्ते पर लिखे विचार को पढ़ो।',
      'te-IN': 'ఆకుపై ఉన్న ఆలోచనను చదవండి.',
    },
  },
  {
    id: 'forest', label: 'Forest', emoji: '🌲', carrier: 'leaf', CarrierIcon: LeafIcon,
    water: false, motion: 'horizon', lanes: [41, 59],
    background: {
      backgroundColor: '#9fc3ad',
      backgroundImage: 'linear-gradient(180deg, #c3dccd 0%, #d9eadf 38%, #6f9a7c 44%, #4b7558 100%)',
    },
    text: {
      readStep: 'Read the thought on the leaf',
      travel: 'Drift away down the forest path',
      watch: 'Let your thought drift away down the path, between the trees. You don\u2019t have to hold on to it.',
      pause: 'Pause Forest', resume: 'Resume Forest',
      clientEmpty: 'Watching the forest…',
      tip: 'Pause the forest any time you want to sit with one leaf.',
    },
    voiceRead: {
      'en-IN': 'Read the thought on the leaf.',
      'hi-IN': 'पत्ते पर लिखे विचार को पढ़ो।',
      'te-IN': 'ఆకుపై ఉన్న ఆలోచనను చదవండి.',
    },
  },
  {
    id: 'lake', label: 'Lake', emoji: '🏞️', carrier: 'boat', CarrierIcon: Sailboat,
    water: true, motion: 'horizon', lanes: [34, 66],
    background: {
      backgroundColor: '#7aa0b0',
      backgroundImage: [
        'linear-gradient(180deg, #eea77c 0%, #f6cfa2 28%, #fbe6c6 43%, rgba(0,0,0,0) 44%)',
        'linear-gradient(180deg, #8fb0bb 44%, #4f7f94 68%, #2c5a70 100%)',
      ].join(', '),
    },
    text: {
      readStep: 'Read the thought on the boat',
      travel: 'Sail slowly across the lake',
      watch: 'Let your thought sail slowly across the still lake. You don\u2019t have to hold on to it.',
      pause: 'Pause Lake', resume: 'Resume Lake',
      clientEmpty: 'Watching the lake…',
      tip: 'Pause the lake any time you want to sit with one boat.',
    },
    voiceRead: {
      'en-IN': 'Read the thought on the boat.',
      'hi-IN': 'नाव पर लिखे विचार को पढ़ो।',
      'te-IN': 'పడవపై ఉన్న ఆలోచనను చదవండి.',
    },
  },
  {
    id: 'ocean', label: 'Ocean', emoji: '⛵', carrier: 'boat', CarrierIcon: Sailboat,
    water: true, motion: 'horizon', lanes: [28, 72],
    background: {
      backgroundColor: '#5fb3dc',
      backgroundImage: [
        'linear-gradient(180deg, #9fd6f5 0%, #cdeaf9 40%, rgba(0,0,0,0) 44%)',
        'linear-gradient(180deg, #2f8fc4 44%, #3fa5d6 70%, #6cc3e6 100%)',
      ].join(', '),
    },
    text: {
      readStep: 'Read the thought on the boat',
      travel: 'Sail out to sea',
      watch: 'Let your thought sail away toward the horizon. You don\u2019t have to hold on to it.',
      pause: 'Pause Sea', resume: 'Resume Sea',
      clientEmpty: 'Watching the sea…',
      tip: 'Pause the sea any time you want to sit with one boat.',
    },
    voiceRead: {
      'en-IN': 'Read the thought on the boat.',
      'hi-IN': 'नाव पर लिखे विचार को पढ़ो।',
      'te-IN': 'పడవపై ఉన్న ఆలోచనను చదవండి.',
    },
  },
  {
    id: 'mountains', label: 'Mountains', emoji: '🏔️', carrier: 'cloud', CarrierIcon: Cloud,
    water: false, motion: 'horizon', lanes: [30, 70],
    background: {
      backgroundColor: '#cfe2ef',
      backgroundImage: 'linear-gradient(180deg, #86bfe8 0%, #c6e0f2 40%, #e7eff4 58%, #dfe8ec 100%)',
    },
    text: {
      readStep: 'Read the thought on the cloud',
      travel: 'Drift away over the mountains',
      watch: 'Let your thought drift out over the valley and the mountains. You don\u2019t have to hold on to it.',
      pause: 'Pause Clouds', resume: 'Resume Clouds',
      clientEmpty: 'Watching the mountains…',
      tip: 'Pause the clouds any time you want to sit with one thought.',
    },
    voiceRead: {
      'en-IN': 'Read the thought on the cloud.',
      'hi-IN': 'बादल पर लिखे विचार को पढ़ो।',
      'te-IN': 'మేఘంపై ఉన్న ఆలోచనను చదవండి.',
    },
  },
  {
    id: 'sky', label: 'Sky', emoji: '☁️', carrier: 'cloud', CarrierIcon: Cloud,
    water: false, motion: 'horizon', lanes: [28, 72],
    background: {
      backgroundColor: '#bfe3fb',
      backgroundImage: 'linear-gradient(180deg, #7cc4f2 0%, #a9d9f7 45%, #dff1fc 78%, #fff6e3 100%)',
    },
    text: {
      readStep: 'Read the thought on the cloud',
      travel: 'Drift across the sky',
      watch: 'Let your thought drift away with the clouds. You don\u2019t have to hold on to it.',
      pause: 'Pause Clouds', resume: 'Resume Clouds',
      clientEmpty: 'Watching the clouds…',
      tip: 'Pause the clouds any time you want to sit with one thought.',
    },
    voiceRead: {
      'en-IN': 'Read the thought on the cloud.',
      'hi-IN': 'बादल पर लिखे विचार को पढ़ो।',
      'te-IN': 'మేఘంపై ఉన్న ఆలోచనను చదవండి.',
    },
  },
  {
    id: 'meadow', label: 'Meadow', emoji: '🎈', carrier: 'balloon', CarrierIcon: Balloon,
    water: false, motion: 'up', lanes: [26, 74],
    background: {
      backgroundColor: '#cdeefc',
      backgroundImage: 'linear-gradient(180deg, #8fd0f5 0%, #c7e9fb 55%, #eaf7fd 70%)',
    },
    text: {
      readStep: 'Read the thought on the balloon',
      travel: 'Rise up into the sky',
      watch: 'Let your thought float up and away. You don\u2019t have to hold on to it.',
      pause: 'Pause Balloons', resume: 'Resume Balloons',
      clientEmpty: 'Watching the balloons…',
      tip: 'Pause the balloons any time you want to sit with one thought.',
    },
    voiceRead: {
      'en-IN': 'Read the thought on the balloon.',
      'hi-IN': 'गुब्बारे पर लिखे विचार को पढ़ो।',
      'te-IN': 'బెలూన్‌పై ఉన్న ఆలోచనను చదవండి.',
    },
  },
]
const sceneOf = (id: unknown): Scene => SCENES.find(sc => sc.id === id) ?? SCENES[0]

/* ---------------------------------------------------------------------------
   3D scenery. Every screen draws the same high-detail world, so the therapist
   and the client always see the same place. Flat scenery only where the
   browser has no WebGL at all.
--------------------------------------------------------------------------- */
function hasWebGL(): boolean {
  try {
    const c = document.createElement('canvas')
    const gl = (c.getContext('webgl2') || c.getContext('webgl')) as WebGLRenderingContext | null
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
    return !!gl
  } catch {
    return false
  }
}

interface CalmMindProps {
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
export default function CalmMind({ sessionId, role }: CalmMindProps) {
  const isT = role === 'therapist'

  const [thought, setThought] = useState('')
  const [leaves, setLeaves] = useState<Leaf[]>([])
  const [paused, setPaused] = useState(false)
  const [step, setStep] = useState(0)
  const [input, setInput] = useState('')
  const [sceneId, setSceneId] = useState<SceneId>('river')
  const scene = sceneOf(sceneId)

  /* Background sound for the current place. Local to each browser (each
     person can switch it off); see calmMindSound.ts. */
  // Silent in the module picker's automatic preview until switched on there.
  const isPreview = useIsModulePreview()
  const [soundOn, setSoundOn] = useState(() => (typeof window === 'undefined' || isPreview ? !isPreview : readSoundOn()))
  const ambienceRef = useRef<CalmAmbience | null>(null)
  useEffect(() => {
    const amb = new CalmAmbience()
    ambienceRef.current = amb
    return () => {
      amb.dispose()
      ambienceRef.current = null
    }
  }, [])
  useEffect(() => { ambienceRef.current?.play(scene.id) }, [scene.id])
  useEffect(() => { ambienceRef.current?.setOn(soundOn) }, [soundOn])
  // A preview's choice isn't remembered for real sessions.
  const toggleSound = () => setSoundOn(on => { if (!isPreview) saveSoundOn(!on); return !on })

  /* Realistic 3D scenery, the same on both screens. Never in the picker's
     small preview (one WebGL context per card would be heavy). */
  const [webgl, setWebgl] = useState<boolean | null>(null)
  useEffect(() => { if (!isPreview) setWebgl(hasWebGL()) }, [isPreview])
  /* A lost GPU context or a crash rebuilds the 3D canvas (new key) after a
     moment; only after three failures does this browser stay flat. */
  const [worldFails, setWorldFails] = useState(0)
  const [worldKey, setWorldKey] = useState(0)
  const worldFailed = worldFails >= 3
  const [worldReady, setWorldReady] = useState(false)
  /* The therapist's choice of view for both screens (moduleState.drView): the
     moving 3D place, or a still picture of it. 3D unless set to 'picture'. */
  const [pictureView, setPictureView] = useState(false)
  const can3D = !isPreview && webgl === true && !worldFailed
  const show3D = can3D && !pictureView
  useEffect(() => { if (!show3D) setWorldReady(false) }, [show3D])
  const rebuildTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onWorldFail = useCallback(() => {
    setWorldReady(false)
    setWorldFails(n => n + 1)
    if (rebuildTimer.current) clearTimeout(rebuildTimer.current)
    rebuildTimer.current = setTimeout(() => setWorldKey(k => k + 1), 1500)
  }, [])
  useEffect(() => () => { if (rebuildTimer.current) clearTimeout(rebuildTimer.current) }, [])
  const onWorldReady = useCallback(() => setWorldReady(true), [])
  // Flat scenery shows until the first 3D frame is drawn (and whenever 3D is off).
  const flat = !(show3D && worldReady)
  const picture = SCENE_PICTURE[scene.id]

  /* Voice focus: the background sound drops well below the voices. Set by the
     therapist for both screens (moduleState.drVoiceFocus); on unless turned off. */
  const [voiceFocus, setVoiceFocus] = useState(true)
  useEffect(() => { ambienceRef.current?.setVoiceFocus(voiceFocus) }, [voiceFocus])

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
      if (typeof s.drScene === 'string') setSceneId(sceneOf(s.drScene).id)
      setVoiceFocus(s.drVoiceFocus !== false)
      setPictureView(s.drView === 'picture')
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
      // The river narrows toward the horizon, so its lanes stay near the
      // middle third; the open places use more of the width.
      lane: scene.lanes[0] + Math.random() * (scene.lanes[1] - scene.lanes[0]),
    }
    write({ 'moduleState.drThought': t, 'moduleState.drLeaves': [...leaves, leaf] })
    logModuleEvent(sessionId, {
      module: 'calm-mind',
      type: 'thought_defused',
      detail: `Practiced defusing the thought: "${t}" (${scene.label})`,
    })
    if (!txt) setInput('')
  }, [isT, input, leaves, write, sessionId, scene])

  const chooseScene = useCallback((id: SceneId) => { if (isT) write({ 'moduleState.drScene': id }) }, [isT, write])
  const toggleVoiceFocus = useCallback(() => { if (isT) write({ 'moduleState.drVoiceFocus': !voiceFocus }) }, [isT, voiceFocus, write])
  const toggleView = useCallback(() => {
    if (!isT) return
    setPictureView(!pictureView) // at once here; the snapshot confirms it
    write({ 'moduleState.drView': pictureView ? '3d' : 'picture' })
  }, [isT, pictureView, write])

  const releaseAll = useCallback(() => { if (isT) write({ 'moduleState.drLeaves': [] }) }, [isT, write])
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
    const line = n === 0 ? scene.voiceRead[lang] : VOICE_LINES[lang].steps[n] ?? ''
    staadSpeak({ text: line, language: lang, type: 'instruction' })
    // Steps 1 and 2 are about the thought itself, so it's read after the prompt
    // as its own line (queued behind it). The thought is typed by the therapist
    // and is often English in a Hindi/Telugu session; spoken separately,
    // staadVoice gives it the voice for its own script instead of having the
    // Hindi/Telugu voice mispronounce it as part of one mixed sentence.
    if (n <= 1 && text) staadSpeak({ text, language: lang, type: 'instruction' })
  }, [thought, scene])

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
        /* It also closes in on the vanishing point at the middle of the
           horizon, like anything moving straight away: the sideways offset
           shrinks in step with the height above the horizon (44%), so a leaf
           stays on the river as the river narrows. --lane is its start. */
        @keyframes cm-flow {
          0%   { top: 74%; left: var(--lane); transform: translate(-50%,-50%) scale(1);    opacity: 1 }
          12%  { top: 70%; left: calc(50% + (var(--lane) - 50%) * 0.867); transform: translate(-50%,-50%) scale(0.9);  opacity: 1 }
          78%  { opacity: 1 }
          100% { top: 46%; left: calc(50% + (var(--lane) - 50%) * 0.067); transform: translate(-50%,-50%) scale(0.24); opacity: 0 }
        }
        /* Balloons rise straight up and out of the top of the frame. */
        @keyframes cm-rise {
          0%   { top: 74%; transform: translate(-50%,-50%) scale(1);   opacity: 1 }
          80%  { opacity: 1 }
          100% { top: -12%; transform: translate(-50%,-50%) scale(0.55); opacity: 0 }
        }
        @keyframes cm-sway { from { transform: translateX(-24px) } to { transform: translateX(24px) } }
        @keyframes cm-bob { 0%,100%{transform:translateY(0) rotate(-2deg)} 50%{transform:translateY(-6px) rotate(2deg)} }
        @keyframes cm-ripple { 0%,100%{opacity:0.3} 50%{opacity:0.6} }
        @keyframes cm-breathe { 0%,100%{transform:scale(1);opacity:0.5} 50%{transform:scale(1.25);opacity:0.9} }
        /* Flowing water. The current runs away from the viewer, so the streaks
           scroll UP the frame (the same way the leaves travel) while the
           surface ripples drift sideways. */
        @keyframes cm-current { from { background-position: 0 0, 0 0 } to { background-position: 0 -120px, 0 -60px } }
        @keyframes cm-drift { from { transform: translateX(0) } to { transform: translateX(-50%) } }
        @keyframes cm-drift-r { from { transform: translateX(-50%) } to { transform: translateX(0) } }
        @keyframes cm-glint { 0%,100%{opacity:0;transform:scale(0.6)} 50%{opacity:0.9;transform:scale(1)} }
        @keyframes cm-twinkle { 0%,100%{opacity:0.25;transform:scale(0.8)} 50%{opacity:1;transform:scale(1.15)} }
        .cm-input::placeholder { color: #93a29a; }
        .cm-input:focus { border-color: ${GREEN}; box-shadow: 0 0 0 3px rgba(31,122,68,0.14); }
        .cm-cta:not(:disabled):hover { background: #1a6b3b; }
        .cm-ghost:hover { border-color: ${GREEN}; color: ${GREEN}; }
        .cm-link:hover { color: ${GREEN}; text-decoration: underline; }
      `}</style>

      {/* ---- Three-step instruction strip: one row, the current step widest
          and highlighted (it used to be three stacked rows, ~140px of height
          the scene needs more). No hero title: ModuleStage prints it. ---- */}
      <div style={{ flexShrink: 0, display: 'flex', gap: 6 }}>
        {[scene.text.readStep, STEPS[1], STEPS[2]].map((s, i) => {
          const active = step === i
          const { Icon, tint } = STEP_ICONS[i]
          return (
            <div key={i} title={s} style={{
              flex: active ? '1.7 1 0' : '1 1 0', minWidth: 0,
              display: 'flex', alignItems: 'center', gap: 8,
              padding: '5px 6px 5px 11px', minHeight: 40, borderRadius: 12,
              background: active ? MINT : '#f7f9f8',
              border: `1px solid ${active ? MINT_LINE : BORDER}`,
              transition: 'background .2s, border-color .2s, flex-grow .25s',
            }}>
              <Icon size={16} color={tint} strokeWidth={2.1} style={{ flexShrink: 0 }} />
              <span style={{
                fontSize: 16, lineHeight: 1.3, minWidth: 0,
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
                    marginLeft: 'auto', flexShrink: 0, width: 30, height: 30, borderRadius: '50%',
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
        ...scene.background,
      }}>

        {/* ===== Water layer: ripples, drifting leaves, sparkles. Sits behind
            every card so a leaf can float the full width of the scene. ===== */}
        <div aria-hidden style={{ position: 'absolute', inset: 0, zIndex: 0, pointerEvents: 'none', overflow: 'hidden' }}>
          {/* A still picture of the place, when it has one; otherwise the drawn scenery. */}
          {flat && picture && (
            <div style={{
              position: 'absolute', inset: 0,
              background: `url("${picture}") center 44% / cover no-repeat`,
            }} />
          )}
          {flat && !picture && <SceneBackdrop scene={scene.id} paused={paused} />}

          {show3D && (
            <CalmWorld3D key={worldKey} world={scene.id} paused={paused} onFail={onWorldFail} onReady={onWorldReady} />
          )}

          {/* Moving water: a receding band of streaks flowing toward the
              horizon, trapezoid-clipped to the river's narrowing banks. */}
          {flat && !picture && STREAM_CLIP[scene.id] && <div style={{
            position: 'absolute', left: 0, right: 0, top: '44%', bottom: 0,
            clipPath: STREAM_CLIP[scene.id],
            WebkitMaskImage: 'linear-gradient(180deg, transparent 0%, #000 30%)',
            maskImage: 'linear-gradient(180deg, transparent 0%, #000 30%)',
            background: [
              'repeating-linear-gradient(180deg, rgba(255,255,255,0) 0 26px, rgba(255,255,255,0.22) 26px 29px, rgba(255,255,255,0) 29px 40px)',
              'repeating-linear-gradient(172deg, rgba(120,200,240,0) 0 14px, rgba(255,255,255,0.12) 14px 16px)',
            ].join(', '),
            animation: 'cm-current 4s linear infinite',
            animationPlayState: paused ? 'paused' : 'running',
          }} />}

          {/* ripple lines across the water band, drifting with the surface */}
          {flat && !picture && scene.water && [58, 68, 78, 88].map((top, i) => (
            <div key={i} style={{
              position: 'absolute', top: `${top}%`, left: 0, width: '200%', height: 20,
              animation: `${i % 2 ? 'cm-drift-r' : 'cm-drift'} ${14 + i * 4}s linear infinite`,
              animationPlayState: paused ? 'paused' : 'running',
            }}>
              <svg width="100%" height="20" preserveAspectRatio="none" viewBox="0 0 1600 20"
                style={{ display: 'block', animation: `cm-ripple ${3 + i}s ease-in-out infinite` }}>
                <path d="M0,10 Q50,3 100,10 T200,10 T300,10 T400,10 T500,10 T600,10 T700,10 T800,10 T900,10 T1000,10 T1100,10 T1200,10 T1300,10 T1400,10 T1500,10 T1600,10" fill="none" stroke="rgba(255,255,255,0.5)" strokeWidth="1.6" />
              </svg>
            </div>
          ))}

          {/* sun glints catching the current */}
          {flat && !picture && scene.water && [
            { l: 30, t: 72, d: '0s' }, { l: 62, t: 64, d: '1.3s' }, { l: 46, t: 84, d: '2.1s' },
            { l: 72, t: 90, d: '0.6s' }, { l: 22, t: 92, d: '1.8s' }, { l: 54, t: 56, d: '2.7s' },
          ].map((g, k) => (
            <span key={k} style={{
              position: 'absolute', left: `${g.l}%`, top: `${g.t}%`, width: 16, height: 3, borderRadius: 2,
              background: 'rgba(255,255,255,0.85)', boxShadow: '0 0 6px rgba(255,255,255,0.8)',
              animation: 'cm-glint 3.2s ease-in-out infinite', animationDelay: g.d,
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
                      position: 'absolute', left: `${lane}%`, top: '74%',
                      ['--lane' as string]: `${lane}%`,
                      transform: 'translate(-50%,-50%)',
                      animation: `${scene.motion === 'up' ? 'cm-rise' : 'cm-flow'} ${dur}s linear forwards`,
                      animationDelay: `${idx * 0.4}s`,
                      // Pausing must FREEZE the leaf where it is. This used to be
                      // `animation: none`, which tore the animation off the
                      // element: the leaf snapped back to its start position and
                      // replayed from the top on resume. play-state holds the
                      // current frame and carries on from it.
                      animationPlayState: paused ? 'paused' : 'running',
                    }
                  : {
                      // Placed but not yet released: waiting at the near bank,
                      // high enough that the controls along the bottom never
                      // cover the thought. Release starts from the same spot.
                      position: 'absolute', left: `${lane}%`, top: '74%',
                      transform: 'translate(-50%,-50%)',
                    }}
              >
                <div style={{
                  animation: 'cm-bob 3s ease-in-out infinite',
                  animationPlayState: paused ? 'paused' : 'running',
                  position: 'relative', width: w, height: h,
                }}>
                  {/* ripple rings the carrier sits inside (water places only) */}
                  {scene.water && (
                    <svg width={w * 1.3} height={h * 0.9} viewBox="0 0 190 62" style={{ position: 'absolute', left: w * -0.15, top: h * 0.56, opacity: 0.7 }}>
                      <ellipse cx="95" cy="31" rx="88" ry="24" fill="none" stroke="rgba(255,255,255,0.55)" strokeWidth="1.6" />
                      <ellipse cx="95" cy="31" rx="66" ry="17" fill="none" stroke="rgba(255,255,255,0.45)" strokeWidth="1.4" />
                      <ellipse cx="95" cy="31" rx="44" ry="11" fill="none" stroke="rgba(255,255,255,0.35)" strokeWidth="1.2" />
                    </svg>
                  )}

                  <CarrierArt carrier={scene.carrier} uid={leaf.id} w={w} h={h} />

                  {/* The thought itself. Dark ink with a light halo: the blade is
                      a bright yellow-green, so white type would disappear on it. */}
                  <div style={{
                    position: 'absolute', left: 0, right: 0,
                    top: `${CARRIER_TEXT[scene.carrier].top}%`, bottom: `${CARRIER_TEXT[scene.carrier].bottom}%`,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    fontSize: focus ? 22 : 17, fontWeight: 800, color: CARRIER_TEXT[scene.carrier].color, textAlign: 'center',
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
                      transform: 'rotate(45deg)', animation: `cm-twinkle 2.4s ease-in-out infinite`,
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
                <scene.CarrierIcon size={21} color={GREEN} strokeWidth={2.1} />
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
                      className="cm-input"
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
                    className="cm-cta"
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
                    <scene.CarrierIcon size={17} color="#ffffff" strokeWidth={2.2} />
                    Place on {capitalize(scene.carrier)}
                  </button>

                  {/* Keeps the original "duplicate thought" action reachable. */}
                  {!!thought && (
                    <button
                      className="cm-link"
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
                { Icon: scene.CarrierIcon, tint: '#2F8F4E', text: `Be placed on a ${scene.carrier}` },
                { Icon: Waves, tint: '#2F8F4E', text: scene.text.travel },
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
              <scene.CarrierIcon size={18} color={GREEN} strokeWidth={2.1} />
              <div style={{ fontSize: 17, fontWeight: 800, color: HEAD, margin: '4px 0 8px', lineHeight: 1.25 }}>
                Watch it float…
              </div>
              <div style={{ fontSize: 16.5, lineHeight: 1.5, color: INK }}>
                {scene.text.watch}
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
                  `Notice the thought as something on the ${scene.carrier}, not as a fact.`,
                  scene.text.tip,
                  'Change the place any time from the picker at the top right.',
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
              <button className="cm-ghost" onClick={() => setShowTips(v => !v)} style={{ ...btnStyle, background: showTips ? MINT : '#ffffff' }}>
                <HelpCircle size={15} strokeWidth={2.1} />
                Help &amp; Tips
              </button>
              {isT && (
                <button className="cm-ghost" onClick={togglePause} style={btnStyle}>
                  {paused ? <Play size={15} strokeWidth={2.2} /> : <Pause size={15} strokeWidth={2.2} />}
                  {paused ? scene.text.resume : scene.text.pause}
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
                  <button className="cm-ghost" onClick={releaseAll} style={btnStyle}>
                    <Wind size={15} strokeWidth={2.1} />
                    Release
                  </button>
                  <button
                    className="cm-cta"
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

        {/* Place picker — therapist only; the client's screen follows. */}
        {isT && (
          <div role="radiogroup" aria-label="Choose a place" style={{
            position: 'absolute', top: 12, right: 12, zIndex: 2,
            display: 'flex', gap: 4, padding: 4, borderRadius: 999,
            background: 'rgba(255,255,255,0.94)', border: `1px solid ${BORDER}`, boxShadow: CARD_SHADOW,
          }}>
            {SCENES.map(sc => {
              const active = sc.id === scene.id
              return (
                <button
                  key={sc.id}
                  role="radio"
                  aria-checked={active}
                  onClick={() => chooseScene(sc.id)}
                  title={`Move to the ${sc.label.toLowerCase()}`}
                  aria-label={sc.label}
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: 5,
                    padding: active ? '6px 12px' : '6px 8px', borderRadius: 999,
                    border: `1.5px solid ${active ? GREEN : 'transparent'}`,
                    background: active ? MINT : 'transparent',
                    color: active ? HEAD : INK_SOFT, fontSize: 15, fontWeight: active ? 700 : 600,
                    fontFamily: '"DM Sans", sans-serif', cursor: 'pointer', whiteSpace: 'nowrap',
                  }}
                >
                  <span aria-hidden>{sc.emoji}</span>
                  {/* Seven places: only the current one is named, to keep the bar short. */}
                  {active && sc.label}
                </button>
              )
            })}
            <span aria-hidden style={{ width: 1, margin: '4px 2px', background: BORDER }} />
            <SoundButton on={soundOn} onToggle={toggleSound} />
            <VoiceFocusButton on={voiceFocus} onToggle={toggleVoiceFocus} />
            {/* Only where 3D can run here; otherwise the picture is all there is. */}
            {can3D && <ViewButton picture={pictureView} onToggle={toggleView} />}
          </div>
        )}
        {/* The client has no picker, but can still switch the sound off. */}
        {!isT && (
          <div style={{
            position: 'absolute', top: 12, right: 12, zIndex: 2, padding: 4, borderRadius: 999,
            background: 'rgba(255,255,255,0.94)', border: `1px solid ${BORDER}`, boxShadow: CARD_SHADOW,
          }}>
            <SoundButton on={soundOn} onToggle={toggleSound} />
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
            {isT ? `Place a thought on a ${scene.carrier}` : scene.text.clientEmpty}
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

function SoundButton({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <button
      onClick={onToggle}
      aria-pressed={on}
      aria-label={on ? 'Turn background sound off' : 'Turn background sound on'}
      title={on ? 'Background sound on' : 'Background sound off'}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 5,
        padding: '6px 11px', borderRadius: 999, border: '1.5px solid transparent',
        background: on ? MINT : 'transparent', color: on ? HEAD : MUTED,
        fontSize: 15, fontWeight: 600, fontFamily: '"DM Sans", sans-serif', cursor: 'pointer', whiteSpace: 'nowrap',
      }}
    >
      {on ? <Volume2 size={15} strokeWidth={2.2} /> : <VolumeX size={15} strokeWidth={2.2} />}
      Sound
    </button>
  )
}

/* Therapist only; applies on both screens. Shows what a press switches to. */
function ViewButton({ picture, onToggle }: { picture: boolean; onToggle: () => void }) {
  return (
    <button
      onClick={onToggle}
      aria-label={picture ? 'Switch to the moving 3D place (both screens)' : 'Switch to a still picture of this place (both screens)'}
      title={picture ? 'Showing a still picture. Switch to the moving 3D place (both screens)' : 'Showing the moving 3D place. Switch to a still picture (both screens)'}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 5,
        padding: '6px 11px', borderRadius: 999, border: '1.5px solid transparent',
        background: 'transparent', color: HEAD,
        fontSize: 15, fontWeight: 600, fontFamily: '"DM Sans", sans-serif', cursor: 'pointer', whiteSpace: 'nowrap',
      }}
    >
      {picture ? <Box size={15} strokeWidth={2.2} /> : <ImageIcon size={15} strokeWidth={2.2} />}
      {picture ? '3D' : 'Picture'}
    </button>
  )
}

/* Therapist only; applies on both screens. */
function VoiceFocusButton({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <button
      onClick={onToggle}
      aria-pressed={on}
      aria-label={on ? 'Voice focus on: background sound is low. Turn off' : 'Turn voice focus on: lower the background sound'}
      title={on ? 'Voice focus on: background sound is low so voices are clear (both screens)' : 'Voice focus off: background sound at normal level'}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 5,
        padding: '6px 11px', borderRadius: 999, border: '1.5px solid transparent',
        background: on ? MINT : 'transparent', color: on ? HEAD : MUTED,
        fontSize: 15, fontWeight: 600, fontFamily: '"DM Sans", sans-serif', cursor: 'pointer', whiteSpace: 'nowrap',
      }}
    >
      <Mic size={15} strokeWidth={2.2} />
      Voice focus
    </button>
  )
}

const capitalize = (w: string) => w.charAt(0).toUpperCase() + w.slice(1)

/* Where the thought's text sits on each carrier (percent of its box), and its
   colour: always dark ink, since every carrier is drawn light or mid-tone. */
const CARRIER_TEXT: Record<Carrier, { top: number; bottom: number; color: string }> = {
  leaf: { top: 0, bottom: 0, color: '#173D1C' },
  cloud: { top: 24, bottom: 10, color: '#1E3A57' },
  boat: { top: 7, bottom: 50, color: '#1E3A57' },
  balloon: { top: 6, bottom: 24, color: '#4A1410' },
}

/** The thing that carries a thought, drawn in a 185x120 box. */
function CarrierArt({ carrier, uid, w, h }: { carrier: Carrier; uid: string; w: number; h: number }) {
  const gid = `cm-g-${uid}`
  const svg = (children: React.ReactNode, shadow: string) => (
    <svg width={w} height={h} viewBox="0 0 185 120" style={{ position: 'absolute', inset: 0, overflow: 'visible', filter: `drop-shadow(${shadow})` }}>
      {children}
    </svg>
  )
  if (carrier === 'cloud') {
    return svg(<>
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#DCE9F5" />
        </linearGradient>
      </defs>
      <path
        d="M38,106 C12,106 4,80 24,70 C14,48 36,28 60,38 C66,14 104,4 124,26 C142,12 172,26 168,54 C188,60 186,98 160,106 Z"
        fill={`url(#${gid})`} stroke="rgba(110,140,175,0.55)" strokeWidth="2"
      />
      <path d="M40,96 C70,100 120,100 156,96" stroke="rgba(150,175,205,0.45)" strokeWidth="2" fill="none" strokeLinecap="round" />
    </>, '0 8px 14px rgba(40,80,120,0.22)')
  }
  if (carrier === 'boat') {
    return svg(<>
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#F6D9A8" />
          <stop offset="100%" stopColor="#D9A35E" />
        </linearGradient>
      </defs>
      {/* mast, a broad square sail the thought is written on, and a pennant */}
      <line x1="92" y1="0" x2="92" y2="62" stroke="#7A5530" strokeWidth="3" strokeLinecap="round" />
      <path
        d="M28,8 C70,2 114,2 156,8 C162,26 162,44 156,62 C114,57 70,57 28,62 C22,44 22,26 28,8 Z"
        fill="#FFFDF7" stroke="#9FB3C4" strokeWidth="1.8" strokeLinejoin="round"
      />
      <path d="M92,-6 L108,-2 L92,2 Z" fill="#E8646E" />
      {/* hull */}
      <path
        d="M10,60 L175,60 C170,86 152,106 128,110 L58,110 C34,106 16,86 10,60 Z"
        fill={`url(#${gid})`} stroke="#9A6B2F" strokeWidth="2.2" strokeLinejoin="round"
      />
      <path d="M16,68 L169,68" stroke="rgba(255,255,255,0.55)" strokeWidth="2.4" strokeLinecap="round" />
    </>, '0 6px 10px rgba(20,50,80,0.28)')
  }
  if (carrier === 'balloon') {
    return svg(<>
      <defs>
        <radialGradient id={gid} cx="0.38" cy="0.32" r="0.75">
          <stop offset="0%" stopColor="#FFD3C8" />
          <stop offset="60%" stopColor="#F79A86" />
          <stop offset="100%" stopColor="#E0614D" />
        </radialGradient>
      </defs>
      <ellipse cx="92" cy="50" rx="78" ry="47" fill={`url(#${gid})`} stroke="#C24E3D" strokeWidth="2" />
      <ellipse cx="58" cy="28" rx="16" ry="8" fill="rgba(255,255,255,0.45)" transform="rotate(-20 58 28)" />
      <path d="M86,96 L98,96 L92,103 Z" fill="#C24E3D" />
      <path d="M92,103 C84,110 100,114 90,122 C84,128 96,132 92,140" stroke="#8A5A50" strokeWidth="1.6" fill="none" />
    </>, '0 8px 12px rgba(120,40,30,0.25)')
  }
  // leaf: drawn to the delivered art's silhouette and palette, a broad blade with a pale rib and veins
  return svg(<>
    <defs>
      <linearGradient id={gid} x1="0.1" y1="0" x2="0.75" y2="1">
        <stop offset="0%" stopColor="#A8D95F" />
        <stop offset="55%" stopColor="#7BC24E" />
        <stop offset="100%" stopColor="#4E9B3F" />
      </linearGradient>
    </defs>
    <path
      d="M12,74 C18,34 60,8 108,8 C146,8 172,26 178,50 C170,88 128,112 82,112 C46,112 18,98 12,74 Z"
      fill={`url(#${gid})`} stroke="#37793A" strokeWidth="2.2"
    />
    <path d="M16,76 C60,66 128,40 176,50" stroke="rgba(255,255,255,0.62)" strokeWidth="2.6" fill="none" strokeLinecap="round" />
    <g stroke="rgba(255,255,255,0.34)" strokeWidth="1.7" fill="none" strokeLinecap="round">
      <path d="M52,71 C62,54 74,40 86,30" /><path d="M84,63 C94,48 108,34 120,26" />
      <path d="M116,55 C126,44 140,34 152,30" /><path d="M60,84 C74,78 92,68 104,58" />
      <path d="M96,92 C112,84 130,72 144,62" />
    </g>
  </>, '0 6px 12px rgba(20,60,40,0.30)')
}

/** A small background cloud, for the open-air places. */
function PuffCloud({ left, top, width, opacity = 0.9, dur, paused }: { left: string; top: string; width: number; opacity?: number; dur: number; paused: boolean }) {
  return (
    <div style={{
      position: 'absolute', left, top, opacity,
      animation: `cm-sway ${dur}s ease-in-out infinite alternate`,
      animationPlayState: paused ? 'paused' : 'running',
    }}>
      <svg width={width} height={width * 0.5} viewBox="0 0 120 60">
        <path d="M20,54 C4,54 2,36 16,32 C14,16 34,8 46,18 C54,2 84,2 90,20 C108,16 120,34 108,44 C116,54 104,56 100,54 Z" fill="#ffffff" />
      </svg>
    </div>
  )
}

/** Where the flat scene's water streaks run: the river, narrowing to the horizon. */
const STREAM_CLIP: Partial<Record<SceneId, string>> = {
  river: 'polygon(36% 0, 64% 0, 100% 100%, 0 100%)',
}

const FOREST_PATH = 'polygon(47% 0, 53% 0, 80% 100%, 20% 100%)'

/** A row of pine silhouettes along the bottom of an SVG box (viewBox 0 0 400 100). */
function pineRow(seed: number, count: number, minH: number, maxH: number, fill: string) {
  let x = 0, k = seed
  const next = () => { k = (k * 9301 + 49297) % 233280; return k / 233280 }
  const parts: string[] = []
  for (let i = 0; i < count; i++) {
    x += 400 / count
    const h = minH + next() * (maxH - minH)
    const w = h * 0.32
    const cx = x - 200 / count + (next() - 0.5) * 8
    parts.push(`M${(cx - w).toFixed(1)},100 L${cx.toFixed(1)},${(100 - h).toFixed(1)} L${(cx + w).toFixed(1)},100 Z`)
  }
  return <path d={parts.join(' ')} fill={fill} />
}

/** Scenery for the places without painted artwork; the river has its image. */
function SceneBackdrop({ scene, paused }: { scene: SceneId; paused: boolean }) {
  const sun = (left: string, top: string, size: number) => (
    <div style={{
      position: 'absolute', left, top, width: size, height: size, borderRadius: '50%',
      background: 'radial-gradient(circle, #FFF6C9 0%, #FFE07A 45%, rgba(255,224,122,0) 72%)',
    }} />
  )
  if (scene === 'sky') {
    return (
      <>
        {sun('76%', '6%', 130)}
        <PuffCloud left="8%" top="10%" width={150} dur={11} paused={paused} />
        <PuffCloud left="44%" top="20%" width={110} opacity={0.75} dur={14} paused={paused} />
        <PuffCloud left="64%" top="40%" width={90} opacity={0.6} dur={9} paused={paused} />
        <PuffCloud left="18%" top="44%" width={80} opacity={0.55} dur={12} paused={paused} />
        {/* distant hills on the horizon */}
        <svg viewBox="0 0 400 60" preserveAspectRatio="none" style={{ position: 'absolute', left: 0, bottom: 0, width: '100%', height: '16%' }}>
          <path d="M0,40 C60,18 110,30 170,22 C230,14 300,34 400,20 L400,60 L0,60 Z" fill="#B9DDB0" />
          <path d="M0,50 C80,36 150,48 230,40 C300,34 350,46 400,40 L400,60 L0,60 Z" fill="#94C98A" />
        </svg>
      </>
    )
  }
  if (scene === 'ocean') {
    return (
      <>
        {sun('62%', '18%', 120)}
        <PuffCloud left="12%" top="8%" width={120} opacity={0.85} dur={13} paused={paused} />
        <PuffCloud left="36%" top="22%" width={80} opacity={0.65} dur={10} paused={paused} />
        {/* a far island and the shimmer of the horizon */}
        <svg viewBox="0 0 200 30" preserveAspectRatio="none" style={{ position: 'absolute', left: '10%', top: '38.5%', width: '22%', height: '6%' }}>
          <path d="M0,30 C30,10 60,4 90,12 C120,2 160,14 200,30 Z" fill="#6E9F8A" />
        </svg>
        <div style={{ position: 'absolute', left: 0, right: 0, top: '44%', height: 2, background: 'rgba(255,255,255,0.7)' }} />
        {/* foam along the near shore */}
        <svg viewBox="0 0 400 30" preserveAspectRatio="none" style={{ position: 'absolute', left: 0, bottom: 0, width: '100%', height: '7%' }}>
          <path d="M0,14 C25,4 50,24 75,14 C100,4 125,24 150,14 C175,4 200,24 225,14 C250,4 275,24 300,14 C325,4 350,24 375,14 C390,8 400,12 400,12 L400,30 L0,30 Z" fill="rgba(255,255,255,0.75)" />
        </svg>
      </>
    )
  }
  if (scene === 'forest') {
    return (
      <>
        {/* sun breaking through the canopy */}
        <div style={{
          position: 'absolute', inset: 0,
          background: 'linear-gradient(120deg, rgba(255,250,220,0.45) 0%, rgba(255,250,220,0) 38%)',
        }} />
        {/* far trees on the horizon, then the path between nearer trees */}
        <svg viewBox="0 0 400 100" preserveAspectRatio="none" style={{ position: 'absolute', left: 0, top: '30%', width: '100%', height: '15%' }}>
          {pineRow(3, 46, 40, 90, '#7fa58c')}
        </svg>
        <div style={{
          position: 'absolute', left: 0, right: 0, top: '44%', bottom: 0,
          clipPath: FOREST_PATH,
          background: 'linear-gradient(180deg, #a08a6a 0%, #8a6f4e 45%, #765a3c 100%)',
        }} />
        <svg viewBox="0 0 400 100" preserveAspectRatio="none" style={{ position: 'absolute', left: 0, top: '4%', width: '36%', height: '62%' }}>
          {pineRow(11, 6, 55, 100, '#2f5a3c')}
        </svg>
        <svg viewBox="0 0 400 100" preserveAspectRatio="none" style={{ position: 'absolute', right: 0, top: '2%', width: '36%', height: '64%' }}>
          {pineRow(29, 6, 55, 100, '#2a5236')}
        </svg>
        <svg viewBox="0 0 400 100" preserveAspectRatio="none" style={{ position: 'absolute', left: '-4%', top: '20%', width: '26%', height: '80%' }}>
          {pineRow(41, 3, 70, 100, '#1f4029')}
        </svg>
        <svg viewBox="0 0 400 100" preserveAspectRatio="none" style={{ position: 'absolute', right: '-4%', top: '18%', width: '26%', height: '82%' }}>
          {pineRow(53, 3, 70, 100, '#1c3b26')}
        </svg>
      </>
    )
  }
  if (scene === 'lake') {
    const peaks = 'M0,50 L0,30 L40,22 L70,30 L110,8 L150,26 L190,16 L230,30 L270,4 L310,24 L350,14 L400,28 L400,50 Z'
    return (
      <>
        {sun('44%', '30%', 110)}
        <PuffCloud left="14%" top="8%" width={120} opacity={0.6} dur={14} paused={paused} />
        <PuffCloud left="62%" top="14%" width={90} opacity={0.5} dur={11} paused={paused} />
        {/* mountains on the far shore, mirrored in the still water */}
        <svg viewBox="0 0 400 100" preserveAspectRatio="none" style={{ position: 'absolute', left: 0, top: '26%', width: '100%', height: '36%' }}>
          <path d={peaks} fill="#8f7f8e" />
          <path d="M110,8 L100,15 L106,14 L112,18 L120,12 Z M270,4 L260,12 L266,11 L272,15 L280,9 Z" fill="#f6ece6" />
          <g transform="translate(0,100) scale(1,-1)" opacity={0.38}><path d={peaks} fill="#8f7f8e" /></g>
          <rect x="0" y="49.5" width="400" height="1" fill="rgba(255,255,255,0.6)" />
        </svg>
        {/* pine shores on both sides, with their reflections */}
        {(['left', 'right'] as const).map((side, i) => (
          <svg key={side} viewBox="0 0 400 100" preserveAspectRatio="none" style={{
            position: 'absolute', [side]: 0, top: '28%', width: '34%', height: '32%',
          }}>
            <g transform="scale(1,0.5)">{pineRow(i ? 17 : 7, 14, 40, 95, '#2b4a35')}</g>
            <g transform="translate(0,100) scale(1,-0.5)" opacity={0.35}>{pineRow(i ? 17 : 7, 14, 40, 95, '#2b4a35')}</g>
          </svg>
        ))}
      </>
    )
  }
  if (scene === 'mountains') {
    return (
      <>
        {sun('74%', '7%', 120)}
        {/* far snowy range, nearer darker ridges */}
        <svg viewBox="0 0 400 100" preserveAspectRatio="none" style={{ position: 'absolute', left: 0, top: '10%', width: '100%', height: '40%' }}>
          <path d="M0,100 L0,62 L30,46 L60,58 L100,14 L130,40 L160,30 L200,52 L240,6 L280,44 L310,30 L350,48 L380,24 L400,36 L400,100 Z" fill="#a6b9ca" />
          <path d="M88,28 L100,14 L112,30 L104,27 L98,32 Z M228,22 L240,6 L254,24 L246,21 L238,27 Z M372,32 L380,24 L389,33 L382,31 Z M152,36 L160,30 L168,37 L161,35 Z" fill="#ffffff" />
          <path d="M0,100 L0,78 L50,60 L90,74 L140,52 L190,72 L250,56 L300,76 L350,58 L400,70 L400,100 Z" fill="#7e98a8" />
        </svg>
        {/* the valley filled with cloud */}
        <div style={{
          position: 'absolute', left: 0, right: 0, top: '44%', height: '30%',
          background: 'linear-gradient(180deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.85) 40%, rgba(240,245,248,0.9) 100%)',
        }} />
        <PuffCloud left="4%" top="50%" width={170} opacity={0.95} dur={16} paused={paused} />
        <PuffCloud left="38%" top="46%" width={130} opacity={0.9} dur={12} paused={paused} />
        <PuffCloud left="68%" top="52%" width={180} opacity={0.95} dur={14} paused={paused} />
        {/* the grassy ledge you are standing on */}
        <svg viewBox="0 0 400 60" preserveAspectRatio="none" style={{ position: 'absolute', left: 0, bottom: 0, width: '100%', height: '20%' }}>
          <path d="M0,18 C60,8 120,20 180,12 C240,6 320,18 400,10 L400,60 L0,60 Z" fill="#6f8f4a" />
          <path d="M0,34 C80,24 170,36 260,28 C320,24 360,32 400,28 L400,60 L0,60 Z" fill="#5a7a3b" />
          <path d="M40,30 l12,-8 l10,9 Z M300,22 l14,-9 l12,10 Z M200,40 l9,-6 l8,7 Z" fill="#8b877e" />
        </svg>
      </>
    )
  }
  if (scene === 'meadow') {
    const flowers = [
      { l: 8, b: 6, c: '#F27C9B' }, { l: 16, b: 14, c: '#FFD34E' }, { l: 27, b: 4, c: '#ffffff' },
      { l: 38, b: 11, c: '#B18CF2' }, { l: 61, b: 5, c: '#FFD34E' }, { l: 70, b: 13, c: '#F27C9B' },
      { l: 82, b: 7, c: '#ffffff' }, { l: 91, b: 15, c: '#B18CF2' }, { l: 50, b: 17, c: '#F27C9B' },
    ]
    return (
      <>
        {sun('6%', '6%', 130)}
        <PuffCloud left="52%" top="8%" width={130} dur={12} paused={paused} />
        <PuffCloud left="26%" top="24%" width={90} opacity={0.7} dur={10} paused={paused} />
        {/* rolling hills */}
        <svg viewBox="0 0 400 120" preserveAspectRatio="none" style={{ position: 'absolute', left: 0, bottom: 0, width: '100%', height: '38%' }}>
          <path d="M0,40 C70,10 140,30 210,22 C280,14 340,30 400,18 L400,120 L0,120 Z" fill="#A8D98A" />
          <path d="M0,70 C90,46 170,66 250,54 C320,44 360,58 400,52 L400,120 L0,120 Z" fill="#7CC165" />
        </svg>
        {flowers.map((f, k) => (
          <span key={k} style={{
            position: 'absolute', left: `${f.l}%`, bottom: `${f.b}%`, width: 10, height: 10, borderRadius: '50%',
            background: f.c, boxShadow: '0 0 0 3px rgba(255,255,255,0.35)',
          }} />
        ))}
      </>
    )
  }
  return null
}
