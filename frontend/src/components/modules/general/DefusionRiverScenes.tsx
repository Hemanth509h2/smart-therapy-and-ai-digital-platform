'use client'

import { memo, type ReactNode } from 'react'

/* ---------------------------------------------------------------------------
   Defusion River backdrops — five hand-built, gently animated SVG landscapes.

   Every scene shares ONE river geometry: the water vanishes at the centre of
   the horizon (800, 505 in a 1600x1000 viewBox) and widens to the full frame
   at the bottom. DefusionRiver's leaf animation, current streaks and glints
   are tuned to that shape, so a new scene must keep WATER / HZ as they are.

   The SVG uses `xMidYMid slice`, so the horizon always stays at the vertical
   centre of the stage, whatever its aspect ratio.

   Randomness is seeded so the server render and the client render match.
--------------------------------------------------------------------------- */

export type RiverSceneId = 'meadow' | 'forest' | 'sunset' | 'autumn' | 'night'

export interface LeafPalette { light: string; mid: string; dark: string; stroke: string; ink: string }

export interface RiverSceneMeta {
  id: RiverSceneId
  label: string
  /** CSS background for the picker swatch: a tiny sky / bank / water preview. */
  swatch: string
  /** Solid colour shown under the SVG while it paints. */
  fallback: string
  /** Leaf blade colours, so the leaves belong to the season. */
  leaf: LeafPalette
  /** Colour of the sun-glints on the water overlay. */
  glint: string
}

const GREEN_LEAF: LeafPalette = { light: '#A8D95F', mid: '#7BC24E', dark: '#4E9B3F', stroke: '#37793A', ink: '#173D1C' }

export const RIVER_SCENES: RiverSceneMeta[] = [
  {
    id: 'meadow', label: 'Sunny Meadow',
    swatch: 'linear-gradient(180deg,#5FB4EA 0 46%,#7CC75A 46% 60%,#3C9FD8 60%)',
    fallback: '#9AD3F3', leaf: GREEN_LEAF, glint: 'rgba(255,255,255,0.9)',
  },
  {
    id: 'forest', label: 'Forest Stream',
    swatch: 'linear-gradient(180deg,#DCEED6 0 28%,#3E7A55 28% 60%,#3E8E88 60%)',
    fallback: '#BFDCC7',
    leaf: { light: '#C2E27A', mid: '#8CC653', dark: '#5A9E3E', stroke: '#3B7432', ink: '#173D1C' },
    glint: 'rgba(255,250,215,0.9)',
  },
  {
    id: 'sunset', label: 'Golden Sunset',
    swatch: 'linear-gradient(180deg,#6B4A93 0,#F79A6B 48%,#9D5E8E 62%,#3A3168 100%)',
    fallback: '#D9668A',
    leaf: { light: '#FFE08A', mid: '#F7B045', dark: '#DB7E2C', stroke: '#A4561C', ink: '#43210A' },
    glint: 'rgba(255,226,160,0.95)',
  },
  {
    id: 'autumn', label: 'Autumn Woods',
    swatch: 'linear-gradient(180deg,#9CCBE6 0 38%,#E07B39 38% 60%,#4D8AAE 60%)',
    fallback: '#BFDDEB',
    leaf: { light: '#FFC174', mid: '#F2873F', dark: '#CF5431', stroke: '#93361F', ink: '#3B1206' },
    glint: 'rgba(255,255,255,0.9)',
  },
  {
    id: 'night', label: 'Moonlit Night',
    swatch: 'linear-gradient(180deg,#0A1438 0 52%,#18264F 52% 60%,#2B4583 60%)',
    fallback: '#14214F', leaf: GREEN_LEAF, glint: 'rgba(225,235,255,0.95)',
  },
]

export const DEFAULT_RIVER_SCENE: RiverSceneId = 'meadow'

export function isRiverScene(v: unknown): v is RiverSceneId {
  return typeof v === 'string' && RIVER_SCENES.some(s => s.id === v)
}

export function riverSceneMeta(id: RiverSceneId): RiverSceneMeta {
  return RIVER_SCENES.find(s => s.id === id) ?? RIVER_SCENES[0]
}

/* ============================ shared geometry ============================ */

const W = 1600
const H = 1000
const HZ = 505

const f1 = (n: number) => n.toFixed(1)

const cub = (t: number, a: number, b: number, c: number, d: number) => {
  const u = 1 - t
  return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d
}
/* Banks: a perspective curve with a gentle, irregular wobble so the river
   reads as natural water rather than a canal. The wobble grows toward the
   viewer and is zero at the horizon. */
/** Shared sideways drift of the whole river: a gentle meander. */
const meander = (t: number) => Math.sin(t * 4.4 - 0.4) * 70 * t
const bankL = (t: number): [number, number] => {
  const wob = (Math.sin(t * 21 + 0.6) * 14 + Math.sin(t * 8.3 + 1.9) * 30) * t * t
  return [cub(t, 788, 735, 330, -70) + meander(t) + wob, cub(t, HZ, 552, 720, 1000)]
}
const bankR = (t: number): [number, number] => {
  const y = cub(t, HZ, 552, 720, 1000)
  const wob = (Math.sin(t * 17 + 2.4) * 16 + Math.sin(t * 6.1 + 0.3) * 28) * t * t
  return [W - cub(t, 788, 735, 330, -70) + meander(t) + wob, y]
}

const edgePts = (fn: (t: number) => [number, number]) =>
  Array.from({ length: 61 }, (_, i) => fn(i / 60)).map(([x, y]) => `${f1(x)},${f1(y)}`)
const L_PTS = edgePts(bankL)
const R_PTS = edgePts(bankR)
const WATER = `M${L_PTS.join(' L')} L${f1(W + 80)},${H} L${R_PTS.slice().reverse().join(' L')} Z`
const LEFT_EDGE = `M${L_PTS.join(' L')}`
const RIGHT_EDGE = `M${R_PTS.join(' L')}`

const EDGE_TABLE = Array.from({ length: 101 }, (_, i) => bankL(i / 100))
function leftXAt(y: number) {
  for (const [x, yy] of EDGE_TABLE) if (yy >= y) return x
  return -60
}

function seeded(seed: number) {
  let s = seed % 2147483647
  if (s <= 0) s += 2147483646
  return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646 }
}

/** Rolling hills: a sum of sine waves, filled down below the horizon. */
function ridge(base: number, parts: [number, number, number][], bottom = HZ + 90) {
  let d = `M-40,${bottom}`
  for (let x = -40; x <= W + 40; x += 20) {
    let y = base
    for (const [a, wl, ph] of parts) y -= a * (0.5 + 0.5 * Math.sin((x / wl) * Math.PI * 2 + ph))
    d += ` L${x},${f1(y)}`
  }
  return `${d} L${W + 40},${bottom} Z`
}

/** Mountain silhouette through explicit peak / saddle points. */
function peaks(pts: [number, number][], bottom = HZ + 90) {
  return `M-40,${bottom} L-40,${pts[0][1]} ${pts.map(([x, y]) => `L${x},${y}`).join(' ')} L${W + 40},${pts[pts.length - 1][1]} L${W + 40},${bottom} Z`
}

function pine(x: number, by: number, h: number, w: number) {
  const p = (a: number, b: number) => `${f1(x + a * w)},${f1(by - b * h)}`
  return `M${p(0, 1)} L${p(0.3, 0.66)} L${p(0.15, 0.66)} L${p(0.42, 0.35)} L${p(0.23, 0.35)} L${p(0.5, 0.05)} L${p(-0.5, 0.05)} L${p(-0.23, 0.35)} L${p(-0.42, 0.35)} L${p(-0.15, 0.66)} L${p(-0.3, 0.66)} Z `
    + `M${p(-0.05, 0.06)} L${p(0.05, 0.06)} L${p(0.05, 0)} L${p(-0.05, 0)} Z `
}

function pineRow(seed: number, from: number, to: number, n: number, by: number, hMin: number, hMax: number, jitterY = 0) {
  const r = seeded(seed)
  let d = ''
  for (let i = 0; i < n; i++) {
    const x = from + ((to - from) * (i + r() * 0.8)) / n
    const h = hMin + r() * (hMax - hMin)
    d += pine(x, by + r() * jitterY, h, h * 0.42)
  }
  return d
}

function blade(x: number, y: number, h: number, lean: number, w: number) {
  return `M${f1(x - w)},${f1(y)} Q${f1(x + lean * 0.4)},${f1(y - h * 0.55)} ${f1(x + lean)},${f1(y - h)} Q${f1(x + lean * 0.4 + w * 0.3)},${f1(y - h * 0.5)} ${f1(x + w)},${f1(y)} Z `
}

function tuft(x: number, y: number, s: number) {
  return [-7, -3, 0, 3, 7].map((l, i) => blade(x + l * s * 0.6, y, (14 + (i % 3) * 6) * s, l * s * 1.1, 1.3 * s)).join('')
}

/** A point on the bank, pushed `off` units away from the water's edge. */
function bankPoint(r: () => number, tMin: number, offMin: number, offMax: number): [number, number, number] {
  const t = tMin + r() * (1 - tMin)
  const left = r() < 0.5
  const [x, y] = left ? bankL(t) : bankR(t)
  const off = (offMin + r() * (offMax - offMin)) * t
  return [left ? x - off : x + off, y + (r() - 0.35) * 46 * t, t]
}

/* ============================ shared pieces ============================ */

type Kids = { children?: ReactNode }

function Drift({ dur, delay, children, className = 'drs-cloud' }: Kids & { dur: number; delay: number; className?: string }) {
  return (
    <g className={`drs-anim ${className}`} style={{ animationDuration: `${dur}s`, animationDelay: `${delay}s` }}>
      {children}
    </g>
  )
}

function Cloud({ y, s, dur, delay, fill = '#ffffff', opacity = 0.95 }: { y: number; s: number; dur: number; delay: number; fill?: string; opacity?: number }) {
  return (
    <Drift dur={dur} delay={delay}>
      <g transform={`translate(-320 ${y}) scale(${s})`} fill={fill} opacity={opacity}>
        <ellipse cx="0" cy="6" rx="118" ry="24" />
        <circle cx="-48" cy="-6" r="32" />
        <circle cx="4" cy="-26" r="46" />
        <circle cx="56" cy="-6" r="30" />
        <ellipse cx="-10" cy="12" rx="96" ry="12" fill="#000" opacity="0.04" />
      </g>
    </Drift>
  )
}

function StreakCloud({ y, s, dur, delay, fill, opacity }: { y: number; s: number; dur: number; delay: number; fill: string; opacity: number }) {
  return (
    <Drift dur={dur} delay={delay}>
      <g transform={`translate(-360 ${y}) scale(${s})`} fill={fill} opacity={opacity}>
        <ellipse cx="0" cy="0" rx="170" ry="9" />
        <ellipse cx="60" cy="-10" rx="110" ry="8" />
        <ellipse cx="-40" cy="11" rx="120" ry="6" />
      </g>
    </Drift>
  )
}

function Birds({ seed, n, color, yMin, yMax }: { seed: number; n: number; color: string; yMin: number; yMax: number }) {
  const r = seeded(seed)
  return (
    <>
      {Array.from({ length: n }, (_, i) => {
        const dur = 60 + r() * 40
        const y = yMin + r() * (yMax - yMin)
        const s = 0.7 + r() * 0.7
        return (
          <Drift key={i} dur={dur} delay={-r() * dur}>
            <g transform={`translate(-80 ${f1(y)}) scale(${f1(s)})`}>
              <g className="drs-anim drs-flap" style={{ animationDelay: `${-r()}s` }}>
                <path d="M-13,0 Q-7,-8 0,0 Q7,-8 13,0" fill="none" stroke={color} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
              </g>
            </g>
          </Drift>
        )
      })}
    </>
  )
}

function Ripples({ seed, color, opacity, count = 48 }: { seed: number; color: string; opacity: number; count?: number }) {
  const r = seeded(seed)
  return (
    <g clipPath="url(#drs-water-clip)" stroke={color} strokeOpacity={opacity} strokeLinecap="round">
      {Array.from({ length: count }, (_, i) => {
        const f = Math.pow(r(), 1.35)
        const y = HZ + 6 + (H - HZ - 6) * f
        const lx = leftXAt(y)
        const x = lx + (W - 2 * lx) * (0.06 + 0.88 * r())
        const len = 8 + f * 130
        return <line key={i} x1={f1(x - len / 2)} y1={f1(y)} x2={f1(x + len / 2)} y2={f1(y)} strokeWidth={f1(0.8 + f * 3)} />
      })}
    </g>
  )
}

/** Shimmering column of light reflected on the water below a sun or moon. */
function Reflection({ seed, cx, color, count = 40 }: { seed: number; cx: number; color: string; count?: number }) {
  const r = seeded(seed)
  return (
    <g clipPath="url(#drs-water-clip)" stroke={color} strokeLinecap="round">
      {Array.from({ length: count }, (_, i) => {
        const f = Math.pow(r(), 1.15)
        const y = HZ + 4 + (H - HZ - 4) * f
        const spread = 6 + f * 150
        const x = cx + (r() - 0.5) * spread * 1.6
        const len = (12 + f * 130) * (0.45 + r() * 0.55)
        const dur = 2.2 + r() * 2.4
        return (
          <line key={i} className="drs-anim drs-shimmer"
            style={{ animationDuration: `${f1(dur)}s`, animationDelay: `${f1(-r() * dur)}s` }}
            x1={f1(x - len / 2)} y1={f1(y)} x2={f1(x + len / 2)} y2={f1(y)} strokeWidth={f1(1.2 + f * 4)} />
        )
      })}
    </g>
  )
}

function Foam({ color, width = 4 }: { color: string; width?: number }) {
  return (
    <g fill="none" stroke={color} strokeWidth={width} strokeLinecap="round">
      <path d={LEFT_EDGE} />
      <path d={RIGHT_EDGE} />
    </g>
  )
}

function Rocks({ seed, base, light }: { seed: number; base: string; light: string }) {
  const r = seeded(seed)
  const out: ReactNode[] = []
  for (const side of ['L', 'R'] as const) {
    for (let t = 0.07; t < 1; t += 0.045 + r() * 0.06) {
      const [x, y] = side === 'L' ? bankL(t) : bankR(t)
      const s = 3 + t * t * 30 + r() * t * 12
      const cx = x + (side === 'L' ? -1 : 1) * s * 0.35
      out.push(
        <g key={`${side}${out.length}`}>
          <ellipse cx={f1(cx)} cy={f1(y + s * 0.2)} rx={f1(s * 1.3)} ry={f1(s * 0.36)} fill="#000" opacity="0.12" />
          <ellipse cx={f1(cx)} cy={f1(y)} rx={f1(s * 1.25)} ry={f1(s * 0.72)} fill={base} />
          <ellipse cx={f1(cx - s * 0.32)} cy={f1(y - s * 0.3)} rx={f1(s * 0.62)} ry={f1(s * 0.28)} fill={light} opacity="0.75" />
        </g>,
      )
    }
  }
  return <>{out}</>
}

function BankTufts({ seed, colors, count = 46, offMax = 520 }: { seed: number; colors: string[]; count?: number; offMax?: number }) {
  const r = seeded(seed)
  return (
    <>
      {Array.from({ length: count }, (_, i) => {
        const [x, y, t] = bankPoint(r, 0.12, 14, offMax)
        return <path key={i} d={tuft(x, y, 0.35 + t * 1.5)} fill={colors[i % colors.length]} />
      })}
    </>
  )
}

function Flowers({ seed, count, petals }: { seed: number; count: number; petals: string[] }) {
  const r = seeded(seed)
  return (
    <>
      {Array.from({ length: count }, (_, i) => {
        const [x, y, t] = bankPoint(r, 0.3, 30, 560)
        const s = 2 + t * 6
        const petal = petals[i % petals.length]
        return (
          <g key={i}>
            {[0, 72, 144, 216, 288].map(a => (
              <circle key={a} cx={f1(x + Math.cos((a * Math.PI) / 180) * s * 0.9)} cy={f1(y + Math.sin((a * Math.PI) / 180) * s * 0.9)} r={f1(s * 0.72)} fill={petal} />
            ))}
            <circle cx={f1(x)} cy={f1(y)} r={f1(s * 0.55)} fill="#F4BF3A" />
          </g>
        )
      })}
    </>
  )
}

/** Tall grass in the near corners: frames the scene and gives it depth. */
function ForegroundGrass({ seed, colors, n = 46 }: { seed: number; colors: string[]; n?: number }) {
  const r = seeded(seed)
  const paths: string[] = colors.map(() => '')
  for (let i = 0; i < n; i++) {
    const left = i % 2 === 0
    const dist = r() * 300
    const x = left ? -20 + dist : W + 20 - dist
    const h = (1 - dist / 340) * 150 + 26 + r() * 40
    const lean = (r() - 0.5) * 70 + (left ? 12 : -12)
    paths[i % colors.length] += blade(x, H + 6, h, lean, 4 + r() * 4)
  }
  return <>{paths.map((d, i) => <path key={i} d={d} fill={colors[i]} />)}</>
}

function RoundTree({ x, y, s, c }: { x: number; y: number; s: number; c: { trunk: string; dark: string; mid: string; light: string } }) {
  return (
    <g>
      <ellipse cx={x} cy={y} rx={s * 0.5} ry={s * 0.07} fill="#000" opacity="0.16" />
      <rect x={x - s * 0.055} y={y - s * 0.6} width={s * 0.11} height={s * 0.6} rx={s * 0.03} fill={c.trunk} />
      <circle cx={x - s * 0.3} cy={y - s * 0.66} r={s * 0.34} fill={c.dark} />
      <circle cx={x + s * 0.3} cy={y - s * 0.62} r={s * 0.32} fill={c.dark} />
      <circle cx={x} cy={y - s * 0.9} r={s * 0.42} fill={c.mid} />
      <circle cx={x + s * 0.2} cy={y - s * 0.7} r={s * 0.26} fill={c.mid} />
      <circle cx={x - s * 0.15} cy={y - s * 1.02} r={s * 0.22} fill={c.light} opacity="0.8" />
    </g>
  )
}

function Treeline({ seed, y, from, to, n, rMin, rMax, colors }: { seed: number; y: number; from: number; to: number; n: number; rMin: number; rMax: number; colors: string[] }) {
  const r = seeded(seed)
  return (
    <>
      {Array.from({ length: n }, (_, i) => {
        const x = from + ((to - from) * (i + r())) / n
        const rad = rMin + r() * (rMax - rMin)
        return <circle key={i} cx={f1(x)} cy={f1(y - rad * 0.5 + r() * 6)} r={f1(rad)} fill={colors[Math.floor(r() * colors.length)]} />
      })}
    </>
  )
}

function Fireflies({ seed, n, color, yMin, yMax }: { seed: number; n: number; color: string; yMin: number; yMax: number }) {
  const r = seeded(seed)
  const gid = `drs-ff-${seed}`
  return (
    <>
      <defs>
        <radialGradient id={gid}>
          <stop offset="0" stopColor={color} stopOpacity="0.85" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </radialGradient>
      </defs>
      {Array.from({ length: n }, (_, i) => {
        const x = r() * W
        const y = yMin + r() * (yMax - yMin)
        const dur = 5 + r() * 5
        return (
          <g key={i} className="drs-anim drs-firefly" style={{ animationDuration: `${f1(dur)}s`, animationDelay: `${f1(-r() * dur)}s` }}>
            <circle cx={f1(x)} cy={f1(y)} r="11" fill={`url(#${gid})`} />
            <circle cx={f1(x)} cy={f1(y)} r="2.4" fill={color} />
          </g>
        )
      })}
    </>
  )
}

function Stars({ seed, n }: { seed: number; n: number }) {
  const r = seeded(seed)
  return (
    <>
      {Array.from({ length: n }, (_, i) => {
        const x = r() * W
        const y = Math.pow(r(), 1.3) * (HZ - 70)
        const big = r() < 0.15
        const tw = r() < 0.45
        const dur = 2 + r() * 3
        return (
          <circle key={i} cx={f1(x)} cy={f1(y)} r={big ? 2.2 : f1(0.7 + r() * 1.1)} fill="#ffffff"
            className={tw ? 'drs-anim drs-twinkle' : undefined}
            opacity={tw ? undefined : 0.75}
            style={tw ? { animationDuration: `${f1(dur)}s`, animationDelay: `${f1(-r() * dur)}s` } : undefined} />
        )
      })}
    </>
  )
}

const LEAF_SHAPE = 'M0,-9 C7,-7 9,2 0,10 C-9,2 -7,-7 0,-9 Z M0,-9 L0,10'

function FallingLeaves({ seed, n, colors }: { seed: number; n: number; colors: string[] }) {
  const r = seeded(seed)
  return (
    <>
      {Array.from({ length: n }, (_, i) => {
        const dur = 11 + r() * 9
        const s = 0.9 + r() * 1.1
        return (
          <g key={i} transform={`translate(${f1(r() * (W + 300))} -30) scale(${f1(s)})`}>
            <g className="drs-anim drs-fall" style={{ animationDuration: `${f1(dur)}s`, animationDelay: `${f1(-r() * dur)}s` }}>
              <path d={LEAF_SHAPE} fill={colors[i % colors.length]} stroke="rgba(0,0,0,0.18)" strokeWidth="0.8" />
            </g>
          </g>
        )
      })}
    </>
  )
}

function Mist({ y, h, color, opacity, id }: { y: number; h: number; color: string; opacity: number; id: string }) {
  return (
    <>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={color} stopOpacity="0" />
          <stop offset="0.5" stopColor={color} stopOpacity={opacity} />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <g className="drs-anim drs-mist">
        <rect x={-200} y={y} width={W + 400} height={h} fill={`url(#${id})`} />
      </g>
    </>
  )
}

const vGrad = (id: string, stops: [number, string][], y1 = 0, y2 = HZ + 40) => (
  <linearGradient id={id} gradientUnits="userSpaceOnUse" x1="0" y1={y1} x2="0" y2={y2}>
    {stops.map(([o, c]) => <stop key={o} offset={o} stopColor={c} />)}
  </linearGradient>
)

const rGlow = (id: string, color: string, peak = 1) => (
  <radialGradient id={id}>
    <stop offset="0" stopColor={color} stopOpacity={peak} />
    <stop offset="0.3" stopColor={color} stopOpacity={peak * 0.55} />
    <stop offset="1" stopColor={color} stopOpacity="0" />
  </radialGradient>
)

/* ================================ scenes ================================ */

function Meadow() {
  const tree = { trunk: '#7A5A3A', dark: '#3E8A3E', mid: '#55A548', light: '#8FCB5E' }
  return (
    <>
      <defs>
        {vGrad('me-sky', [[0, '#4FA9E6'], [0.55, '#9AD3F3'], [1, '#E6F6FC']])}
        {rGlow('me-sun', '#FFF6C9')}
        {vGrad('me-ground', [[0, '#A6DB78'], [0.35, '#7CC659'], [1, '#3F8F35']], HZ, H)}
        {vGrad('me-water', [[0, '#D4F1FB'], [0.3, '#86D0EF'], [0.7, '#3FA2DA'], [1, '#2A80C0']], HZ, H)}
      </defs>
      <rect width={W} height={HZ + 40} fill="url(#me-sky)" />
      <circle cx="1240" cy="150" r="270" fill="url(#me-sun)" />
      <circle cx="1240" cy="150" r="52" fill="#FFF8DA" />
      <Cloud y={120} s={1.2} dur={190} delay={-30} />
      <Cloud y={230} s={0.8} dur={150} delay={-95} />
      <Cloud y={90} s={0.9} dur={210} delay={-150} />
      <Cloud y={300} s={0.6} dur={170} delay={-10} opacity={0.85} />
      <Birds seed={4} n={4} color="#3D5A6E" yMin={160} yMax={300} />
      <path d={ridge(HZ - 30, [[70, 900, 0.4], [30, 380, 1.8]])} fill="#A9D0D0" />
      <path d={ridge(HZ - 8, [[60, 700, 2.3], [24, 260, 0.6]])} fill="#86BE8A" />
      <Treeline seed={21} y={HZ + 4} from={-40} to={700} n={34} rMin={9} rMax={20} colors={['#4F9A49', '#5FAA52', '#468C43']} />
      <Treeline seed={22} y={HZ + 4} from={900} to={1640} n={34} rMin={9} rMax={20} colors={['#4F9A49', '#5FAA52', '#468C43']} />
      <rect y={HZ - 2} width={W} height={H - HZ + 2} fill="url(#me-ground)" />
      <BankTufts seed={5} colors={['#4E9E3C', '#5FB146', '#3F8A34']} count={60} />
      <path d={WATER} fill="url(#me-water)" />
      <Ripples seed={7} color="#ffffff" opacity={0.42} />
      <Foam color="rgba(255,255,255,0.55)" />
      <Rocks seed={8} base="#A59C84" light="#DAD3BC" />
      <RoundTree x={70} y={640} s={170} c={tree} />
      <RoundTree x={235} y={575} s={105} c={tree} />
      <RoundTree x={1395} y={572} s={100} c={tree} />
      <RoundTree x={1545} y={650} s={180} c={tree} />
      <Flowers seed={9} count={46} petals={['#ffffff', '#ffffff', '#FFD6E5', '#FFF1A8']} />
      <ForegroundGrass seed={10} colors={['#3F8F35', '#4FA43F', '#2F7A2C']} />
    </>
  )
}

function Forest() {
  const r = seeded(31)
  const rays = [140, 420, 980, 1240]
  return (
    <>
      <defs>
        {vGrad('fo-sky', [[0, '#F2F7DC'], [0.6, '#DCEED6'], [1, '#C4E0CB']])}
        {rGlow('fo-light', '#FFF6C4')}
        <linearGradient id="fo-ray" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FFFBE0" stopOpacity="0.55" />
          <stop offset="1" stopColor="#FFFBE0" stopOpacity="0" />
        </linearGradient>
        {vGrad('fo-ground', [[0, '#86AC57'], [0.4, '#5A8A3E'], [1, '#2F5A2C']], HZ, H)}
        {vGrad('fo-water', [[0, '#E9F5DC'], [0.25, '#9ED0BC'], [0.65, '#3F918A'], [1, '#1D5C61']], HZ, H)}
      </defs>
      <rect width={W} height={HZ + 40} fill="url(#fo-sky)" />
      <ellipse cx="800" cy={HZ - 40} rx="520" ry="300" fill="url(#fo-light)" />
      <path d={pineRow(32, -40, 1640, 64, HZ + 8, 90, 175)} fill="#B4D1BF" />
      <Mist y={HZ - 90} h={150} color="#ffffff" opacity={0.6} id="fo-mist1" />
      <path d={pineRow(33, -60, 690, 20, HZ + 34, 190, 320, 10)} fill="#7FA98C" />
      <path d={pineRow(34, 910, 1660, 20, HZ + 34, 190, 320, 10)} fill="#7FA98C" />
      <path d={pineRow(35, -80, 560, 10, HZ + 60, 300, 440, 14)} fill="#55806A" />
      <path d={pineRow(36, 1040, 1680, 10, HZ + 60, 300, 440, 14)} fill="#55806A" />
      {rays.map((x, i) => (
        <g key={x} className="drs-anim drs-ray" style={{ animationDelay: `${-i * 1.7}s`, animationDuration: `${6 + i}s` }}>
          <polygon points={`${x},-20 ${x + 70},-20 ${x + 330},${HZ + 160} ${x + 150},${HZ + 160}`} fill="url(#fo-ray)" />
        </g>
      ))}
      <rect y={HZ - 2} width={W} height={H - HZ + 2} fill="url(#fo-ground)" />
      <BankTufts seed={37} colors={['#3E6E2F', '#557F38', '#2E5A28']} count={70} />
      <path d={WATER} fill="url(#fo-water)" />
      <Ripples seed={38} color="#F4FFF0" opacity={0.36} />
      <Foam color="rgba(240,255,235,0.45)" />
      <Rocks seed={39} base="#7F8873" light="#8FB45A" />
      <path d={pineRow(40, -120, 260, 4, 1075, 760, 980)} fill="#2C4F3E" />
      <path d={pineRow(41, 1340, 1720, 4, 1075, 760, 980)} fill="#2C4F3E" />
      <Fireflies seed={42} n={18} color="#FFF3B0" yMin={HZ - 180} yMax={HZ + 260} />
      <ForegroundGrass seed={43} colors={['#2E5A28', '#3C6E30', '#244A22']} n={54} />
      {/* a few drifting motes high in the light */}
      {Array.from({ length: 6 }, (_, i) => (
        <circle key={i} className="drs-anim drs-twinkle" cx={f1(560 + r() * 480)} cy={f1(180 + r() * 260)} r="1.8" fill="#FFF9D6"
          style={{ animationDuration: `${f1(3 + r() * 3)}s`, animationDelay: `${f1(-r() * 4)}s` }} />
      ))}
    </>
  )
}

function Sunset() {
  const silhouette = { trunk: '#1E1626', dark: '#241B32', mid: '#2C2140', light: '#3A2A4E' }
  const r = seeded(51)
  let reeds = ''
  const heads: ReactNode[] = []
  for (let i = 0; i < 34; i++) {
    const [x, y, t] = bankPoint(r, 0.35, 20, 260)
    const h = 40 + t * 120
    const lean = (r() - 0.5) * 30
    reeds += blade(x, y, h, lean, 1.4 + t * 1.6)
    if (r() < 0.55) heads.push(<ellipse key={i} cx={f1(x + lean * 0.85)} cy={f1(y - h * 0.82)} rx={f1(2 + t * 3)} ry={f1(7 + t * 9)} fill="#3B2418" />)
  }
  return (
    <>
      <defs>
        {vGrad('su-sky', [[0, '#2E2F6E'], [0.3, '#6B4A93'], [0.58, '#D9668A'], [0.8, '#F79A6B'], [1, '#FFD089']])}
        {rGlow('su-glow', '#FFE2A0')}
        <radialGradient id="su-disc" cx="0.5" cy="0.4">
          <stop offset="0" stopColor="#FFF6D2" />
          <stop offset="1" stopColor="#FFC56E" />
        </radialGradient>
        {vGrad('su-ground', [[0, '#4C3A55'], [0.4, '#2C2238'], [1, '#18121F']], HZ, H)}
        {vGrad('su-water', [[0, '#FFD9A2'], [0.28, '#F29B7F'], [0.62, '#9A5C8D'], [1, '#332D63']], HZ, H)}
      </defs>
      <rect width={W} height={HZ + 40} fill="url(#su-sky)" />
      <circle cx="800" cy="430" r="460" fill="url(#su-glow)" />
      <circle cx="800" cy="440" r="76" fill="url(#su-disc)" />
      <StreakCloud y={150} s={1.3} dur={240} delay={-40} fill="#F7B3A4" opacity={0.5} />
      <StreakCloud y={260} s={1} dur={200} delay={-120} fill="#FFC9A0" opacity={0.55} />
      <StreakCloud y={350} s={0.8} dur={180} delay={-70} fill="#FFDCA8" opacity={0.6} />
      <StreakCloud y={90} s={1.1} dur={260} delay={-200} fill="#C98BB0" opacity={0.45} />
      <Birds seed={52} n={5} color="#2A2040" yMin={200} yMax={340} />
      <path d={peaks([[0, 380], [140, 300], [260, 360], [420, 260], [560, 380], [690, 440], [760, 470], [840, 470], [920, 430], [1060, 330], [1180, 390], [1320, 280], [1460, 350], [1600, 300]])} fill="#B06A90" opacity="0.85" />
      <path d={ridge(HZ - 12, [[80, 820, 1.2], [26, 300, 0.3]])} fill="#7A4B85" />
      <path d={ridge(HZ + 4, [[40, 640, 2.8], [14, 210, 1.1]])} fill="#4B3466" />
      <rect y={HZ - 2} width={W} height={H - HZ + 2} fill="url(#su-ground)" />
      <path d={WATER} fill="url(#su-water)" />
      <Ripples seed={53} color="#FFD9B4" opacity={0.32} />
      <Reflection seed={54} cx={800} color="#FFE3A6" count={46} />
      <Foam color="rgba(255,214,170,0.45)" />
      <Rocks seed={55} base="#3A2E46" light="#6E4F6A" />
      <RoundTree x={90} y={640} s={190} c={silhouette} />
      <RoundTree x={250} y={575} s={110} c={silhouette} />
      <RoundTree x={1380} y={575} s={105} c={silhouette} />
      <RoundTree x={1530} y={650} s={200} c={silhouette} />
      <path d={reeds} fill="#1E1626" />
      {heads}
      <ForegroundGrass seed={56} colors={['#1E1626', '#261C30', '#17111C']} />
    </>
  )
}

function Autumn() {
  const leafColors = ['#E07B39', '#C94B36', '#E8B04A', '#D9622B', '#A8402F', '#E89A3C']
  const tA = { trunk: '#6A4630', dark: '#C2502F', mid: '#E07B39', light: '#F4B25C' }
  const tB = { trunk: '#6A4630', dark: '#D08A2E', mid: '#E8B04A', light: '#F8D57A' }
  const r = seeded(61)
  return (
    <>
      <defs>
        {vGrad('au-sky', [[0, '#7FBCE3'], [0.55, '#BFDDEB'], [1, '#F6E2C4']])}
        {rGlow('au-sun', '#FFF1CC')}
        {vGrad('au-ground', [[0, '#D9B867'], [0.4, '#BC8E41'], [1, '#7F5A2C']], HZ, H)}
        {vGrad('au-water', [[0, '#E3F2F4'], [0.3, '#A2CCDB'], [0.7, '#4F8CB0'], [1, '#2C5D83']], HZ, H)}
      </defs>
      <rect width={W} height={HZ + 40} fill="url(#au-sky)" />
      <circle cx="380" cy="160" r="260" fill="url(#au-sun)" />
      <circle cx="380" cy="160" r="46" fill="#FFF6DD" />
      <Cloud y={140} s={1} dur={200} delay={-60} />
      <Cloud y={250} s={0.7} dur={160} delay={-130} opacity={0.88} />
      <Cloud y={100} s={0.85} dur={230} delay={-180} />
      <Birds seed={62} n={3} color="#5A4A3E" yMin={180} yMax={300} />
      <path d={ridge(HZ - 40, [[70, 860, 0.9], [24, 340, 2.1]])} fill="#D5BFA8" />
      <path d={ridge(HZ - 14, [[54, 640, 1.9], [18, 240, 0.4]])} fill="#BE9670" />
      <Treeline seed={63} y={HZ - 6} from={-40} to={720} n={40} rMin={10} rMax={24} colors={leafColors.concat('#8A9A45')} />
      <Treeline seed={64} y={HZ - 6} from={880} to={1640} n={40} rMin={10} rMax={24} colors={leafColors.concat('#8A9A45')} />
      <Treeline seed={65} y={HZ + 6} from={-40} to={740} n={30} rMin={12} rMax={26} colors={leafColors} />
      <Treeline seed={66} y={HZ + 6} from={860} to={1640} n={30} rMin={12} rMax={26} colors={leafColors} />
      <rect y={HZ - 2} width={W} height={H - HZ + 2} fill="url(#au-ground)" />
      <BankTufts seed={67} colors={['#A9853A', '#C49A45', '#8C6A2E']} count={54} />
      {/* leaves already fallen on the banks */}
      {Array.from({ length: 40 }, (_, i) => {
        const [x, y, t] = bankPoint(r, 0.25, 30, 560)
        return <path key={i} d={LEAF_SHAPE} fill={leafColors[i % leafColors.length]}
          transform={`translate(${f1(x)} ${f1(y)}) rotate(${f1(r() * 360)}) scale(${f1(0.5 + t * 1.3)})`} />
      })}
      <path d={WATER} fill="url(#au-water)" />
      <Ripples seed={68} color="#ffffff" opacity={0.4} />
      <Foam color="rgba(255,255,255,0.5)" />
      <Rocks seed={69} base="#9A8E7E" light="#D4CBBC" />
      <RoundTree x={70} y={640} s={175} c={tA} />
      <RoundTree x={240} y={575} s={108} c={tB} />
      <RoundTree x={1390} y={572} s={104} c={tB} />
      <RoundTree x={1545} y={650} s={185} c={tA} />
      <FallingLeaves seed={70} n={16} colors={leafColors} />
      <ForegroundGrass seed={71} colors={['#9C7832', '#B48C3C', '#7E5E28']} />
    </>
  )
}

function Night() {
  return (
    <>
      <defs>
        {vGrad('ni-sky', [[0, '#050B26'], [0.55, '#14214F'], [1, '#2F4479']])}
        {rGlow('ni-moon', '#CFE0FF', 0.7)}
        {vGrad('ni-ground', [[0, '#16283F'], [0.4, '#0E1B2C'], [1, '#070F1B']], HZ, H)}
        {vGrad('ni-water', [[0, '#6382BF'], [0.3, '#2D4886'], [0.7, '#142758'], [1, '#0A1535']], HZ, H)}
      </defs>
      <rect width={W} height={HZ + 40} fill="url(#ni-sky)" />
      <Stars seed={81} n={110} />
      <g className="drs-anim drs-shoot">
        <line x1="300" y1="80" x2="420" y2="130" stroke="#ffffff" strokeWidth="2" strokeLinecap="round" opacity="0.9" />
      </g>
      <circle cx="1040" cy="165" r="230" fill="url(#ni-moon)" />
      <circle cx="1040" cy="165" r="46" fill="#F6F2DC" />
      <circle cx="1026" cy="152" r="9" fill="#E4DDBE" />
      <circle cx="1056" cy="178" r="6" fill="#E4DDBE" />
      <circle cx="1048" cy="146" r="4" fill="#E4DDBE" />
      <Cloud y={250} s={1} dur={240} delay={-60} fill="#3A4C82" opacity={0.6} />
      <Cloud y={130} s={0.8} dur={280} delay={-190} fill="#3A4C82" opacity={0.5} />
      <path d={peaks([[0, 360], [180, 300], [320, 380], [470, 290], [620, 420], [760, 470], [840, 470], [960, 410], [1110, 320], [1250, 400], [1400, 300], [1600, 360]])} fill="#22346A" />
      <path d={ridge(HZ - 6, [[46, 700, 0.2], [16, 240, 1.4]])} fill="#18264F" />
      <path d={pineRow(82, -40, 700, 26, HZ + 12, 60, 130)} fill="#0F1A38" />
      <path d={pineRow(83, 900, 1640, 26, HZ + 12, 60, 130)} fill="#0F1A38" />
      <rect y={HZ - 2} width={W} height={H - HZ + 2} fill="url(#ni-ground)" />
      <BankTufts seed={84} colors={['#132538', '#1A3046', '#0E1C2C']} count={50} />
      <path d={WATER} fill="url(#ni-water)" />
      <Ripples seed={85} color="#C4D6FF" opacity={0.24} />
      <Reflection seed={86} cx={1040} color="#F3EEC8" count={38} />
      <Foam color="rgba(200,220,255,0.3)" />
      <Rocks seed={87} base="#1E2C44" light="#3A5070" />
      <path d={pineRow(88, -120, 250, 4, 1075, 700, 940)} fill="#08111F" />
      <path d={pineRow(89, 1350, 1720, 4, 1075, 700, 940)} fill="#08111F" />
      <Fireflies seed={90} n={26} color="#E6FF8A" yMin={HZ - 60} yMax={H - 40} />
      <ForegroundGrass seed={91} colors={['#0A1626', '#0F1F33', '#07101C']} />
    </>
  )
}

const BODIES: Record<RiverSceneId, typeof Meadow> = {
  meadow: Meadow, forest: Forest, sunset: Sunset, autumn: Autumn, night: Night,
}

const SCENE_CSS = `
  .drs-root { animation: drs-in .7s ease-out both; }
  @keyframes drs-in { from { opacity: 0 } to { opacity: 1 } }
  .drs-cloud { animation-name: drs-cloud; animation-timing-function: linear; animation-iteration-count: infinite; }
  @keyframes drs-cloud { from { transform: translateX(0) } to { transform: translateX(2300px) } }
  .drs-flap { animation: drs-flap .9s ease-in-out infinite; }
  @keyframes drs-flap { 0%,100% { transform: scaleY(1) } 50% { transform: scaleY(-0.55) } }
  .drs-twinkle { animation-name: drs-twinkle; animation-timing-function: ease-in-out; animation-iteration-count: infinite; }
  @keyframes drs-twinkle { 0%,100% { opacity: .25 } 50% { opacity: 1 } }
  .drs-shimmer { animation-name: drs-shimmer; animation-timing-function: ease-in-out; animation-iteration-count: infinite; }
  @keyframes drs-shimmer { 0%,100% { opacity: .15 } 50% { opacity: .95 } }
  .drs-firefly { animation-name: drs-firefly; animation-timing-function: ease-in-out; animation-iteration-count: infinite; }
  @keyframes drs-firefly {
    0%   { transform: translate(0,0);        opacity: .15 }
    25%  { transform: translate(16px,-20px); opacity: 1 }
    50%  { transform: translate(-8px,-36px); opacity: .35 }
    75%  { transform: translate(-22px,-12px); opacity: 1 }
    100% { transform: translate(0,0);        opacity: .15 }
  }
  .drs-ray { animation-name: drs-ray; animation-timing-function: ease-in-out; animation-iteration-count: infinite; }
  @keyframes drs-ray { 0%,100% { opacity: .35 } 50% { opacity: 1 } }
  .drs-mist { animation: drs-mist 22s ease-in-out infinite alternate; }
  @keyframes drs-mist { from { transform: translateX(-90px) } to { transform: translateX(90px) } }
  .drs-fall { animation-name: drs-fall; animation-timing-function: linear; animation-iteration-count: infinite; }
  @keyframes drs-fall {
    0%   { transform: translate(0,0) rotate(0deg);        opacity: 0 }
    8%   { opacity: 1 }
    50%  { transform: translate(-120px,520px) rotate(300deg) }
    90%  { opacity: 1 }
    100% { transform: translate(-260px,1050px) rotate(620deg); opacity: 0 }
  }
  .drs-shoot { animation: drs-shoot 11s ease-in infinite; opacity: 0; }
  @keyframes drs-shoot {
    0%, 86% { transform: translate(0,0); opacity: 0 }
    88%     { opacity: 1 }
    96%     { transform: translate(520px,220px); opacity: 0 }
    100%    { transform: translate(520px,220px); opacity: 0 }
  }
  @media (prefers-reduced-motion: reduce) {
    .drs-root, .drs-anim { animation: none !important; }
  }
`

/** The full-bleed backdrop. Purely decorative; sits under the water layer. */
export const RiverScene = memo(function RiverScene({ scene }: { scene: RiverSceneId }) {
  const Body = BODIES[scene] ?? Meadow
  return (
    <svg
      key={scene}
      className="drs-root"
      aria-hidden
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="xMidYMid slice"
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block', pointerEvents: 'none' }}
    >
      <style>{SCENE_CSS}</style>
      <defs>
        <clipPath id="drs-water-clip"><path d={WATER} /></clipPath>
        <radialGradient id="drs-vignette" cx="0.5" cy="0.45" r="0.75">
          <stop offset="0.6" stopColor="#000" stopOpacity="0" />
          <stop offset="1" stopColor="#000" stopOpacity="0.22" />
        </radialGradient>
      </defs>
      <Body />
      <rect width={W} height={H} fill="url(#drs-vignette)" />
    </svg>
  )
})
