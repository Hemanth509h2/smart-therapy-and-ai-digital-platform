'use client'

// The Calm Mind places as real 3D worlds (three.js via react-three-fiber),
// drawn behind the thought carriers. CalmMind.tsx keeps the carriers (leaf,
// cloud, boat, balloon) as their existing artwork on top, so the camera here is
// fixed to match their CSS motion: the horizon sits 44% from the top, where
// cm-flow sends a released thought, and rivers, streams and valleys run
// straight away from the viewer through the middle, the point the carriers'
// lanes converge on.
//
// Everything is generated in code (water normals, cloud puffs, terrain): no
// textures or HDRs are fetched, so nothing depends on a CDN or the site's CSP.
// Paused: time stops and the canvas renders only on demand, so the water and
// clouds freeze exactly like the carriers. CalmMind shows the old 2D backdrop
// instead when WebGL is missing, the canvas fails, the user prefers reduced
// motion, or the module is only being previewed in the picker.
import { Component, useEffect, useLayoutEffect, useMemo, useRef, type MutableRefObject, type ReactNode } from 'react'
import * as THREE from 'three'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Sky } from '@react-three/drei'
import { Water } from 'three/examples/jsm/objects/Water.js'
import { mergeGeometries, mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js'

export type WorldId = 'river' | 'sky' | 'ocean' | 'meadow' | 'mountains' | 'lake' | 'forest'

const FOV = 50
// Horizon 6% above the centre (44% from the top): tan(pitch) = 0.12 * tan(fov/2).
const PITCH = Math.atan(0.12 * Math.tan(((FOV / 2) * Math.PI) / 180))

type Time = MutableRefObject<number>

// ── small deterministic noise helpers ──────────────────────────────────────

function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hash2(x: number, z: number) {
  const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453
  return s - Math.floor(s)
}

function valueNoise(x: number, z: number) {
  const xi = Math.floor(x), zi = Math.floor(z)
  const xf = x - xi, zf = z - zi
  const u = xf * xf * (3 - 2 * xf), v = zf * zf * (3 - 2 * zf)
  const a = hash2(xi, zi), b = hash2(xi + 1, zi), c = hash2(xi, zi + 1), d = hash2(xi + 1, zi + 1)
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v
}

function fbm(x: number, z: number, octaves = 4) {
  let sum = 0, amp = 0.5, f = 1
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise(x * f, z * f)
    f *= 2
    amp *= 0.5
  }
  return sum // ~0..1
}

/** Ridged noise: sharp crests, for mountain ranges. ~0..1 */
function ridged(x: number, z: number, octaves = 5) {
  let sum = 0, amp = 0.5, f = 1
  for (let i = 0; i < octaves; i++) {
    const n = 1 - Math.abs(valueNoise(x * f, z * f) * 2 - 1)
    sum += amp * n * n
    f *= 2.03
    amp *= 0.5
  }
  return sum / 0.97
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

function sunDir(elevationDeg: number, azimuthDeg: number) {
  return new THREE.Vector3().setFromSphericalCoords(
    1,
    THREE.MathUtils.degToRad(90 - elevationDeg),
    THREE.MathUtils.degToRad(azimuthDeg),
  )
}

// ── generated textures ─────────────────────────────────────────────────────

/** A tileable normal map of small waves, for three's Water shader. */
function makeWaterNormals(): THREE.Texture {
  const N = 256
  const rand = rng(7)
  const waves = Array.from({ length: 36 }, () => {
    const kx = Math.round((rand() - 0.5) * 24)
    const ky = Math.round((rand() - 0.5) * 24)
    const k = Math.hypot(kx, ky) || 1
    return { kx, ky, a: 1 / k, p: rand() * Math.PI * 2 }
  })
  const h = new Float32Array(N * N)
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      let v = 0
      for (const w of waves) v += w.a * Math.sin(((w.kx * x + w.ky * y) / N) * Math.PI * 2 + w.p)
      h[y * N + x] = v
    }
  }
  const data = new Uint8Array(N * N * 4)
  const at = (x: number, y: number) => h[((y + N) % N) * N + ((x + N) % N)]
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * 6
      const dy = (at(x, y + 1) - at(x, y - 1)) * 6
      const n = new THREE.Vector3(-dx, -dy, 1).normalize()
      const i = (y * N + x) * 4
      data[i] = (n.x * 0.5 + 0.5) * 255
      data[i + 1] = (n.y * 0.5 + 0.5) * 255
      data[i + 2] = (n.z * 0.5 + 0.5) * 255
      data[i + 3] = 255
    }
  }
  const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat)
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping
  // DataTexture defaults to nearest-pixel sampling, which drew the water as
  // big square blocks; filter and mipmap it like an image instead.
  tex.magFilter = THREE.LinearFilter
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.generateMipmaps = true
  tex.anisotropy = 4
  tex.needsUpdate = true
  return tex
}

/** A soft cumulus puff (white, a little grey underneath) on a transparent canvas. */
function makeCloudTexture(seed: number): THREE.Texture {
  const S = 256
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = S
  const g = canvas.getContext('2d')!
  const rand = rng(seed)
  for (let i = 0; i < 26; i++) {
    const x = S * (0.2 + rand() * 0.6)
    const y = S * (0.35 + rand() * 0.35) - (i % 3) * 6
    const r = S * (0.09 + rand() * 0.16)
    const shade = 236 + Math.round((y / S) * -30 + 20)
    const grad = g.createRadialGradient(x, y - r * 0.25, r * 0.1, x, y, r)
    grad.addColorStop(0, `rgba(255,255,255,0.95)`)
    grad.addColorStop(0.55, `rgba(${shade},${shade},${shade + 6},0.55)`)
    grad.addColorStop(1, 'rgba(255,255,255,0)')
    g.fillStyle = grad
    g.beginPath()
    g.arc(x, y, r, 0, Math.PI * 2)
    g.fill()
  }
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  return tex
}

// ── shared building blocks ─────────────────────────────────────────────────

function Clock({ t, paused }: { t: Time; paused: boolean }) {
  useFrame((_, dt) => {
    if (!paused) t.current += Math.min(dt, 0.1)
  })
  return null
}

/** Tells CalmMind the first frame is drawn, so it can drop the flat scene. */
function Ready({ onReady }: { onReady: () => void }) {
  const done = useRef(false)
  useFrame(() => {
    if (done.current) return
    done.current = true
    onReady()
  })
  return null
}

/** Fixed camera (see PITCH) with a slow, slight sway so the world feels alive. */
function CameraRig({ height, t }: { height: number; t: Time }) {
  const { camera } = useThree()
  useEffect(() => {
    camera.rotation.order = 'YXZ'
  }, [camera])
  useFrame(() => {
    const s = t.current
    camera.position.set(Math.sin(s * 0.11) * 0.25, height + Math.sin(s * 0.37) * height * 0.012, 0)
    camera.rotation.set(-PITCH, Math.sin(s * 0.07) * 0.006, 0)
  })
  return null
}

function Lights({ sun, sunColor = '#fff3dc', intensity = 2.4, sky = '#cfe6ff', ground = '#6b7f4a', hemi = 1.1 }: {
  sun: THREE.Vector3; sunColor?: string; intensity?: number; sky?: string; ground?: string; hemi?: number
}) {
  return (
    <>
      <hemisphereLight args={[sky, ground, hemi]} />
      <directionalLight position={sun.clone().multiplyScalar(200)} color={sunColor} intensity={intensity} />
    </>
  )
}

/** A sky dome with a plain colour gradient and a soft sun. Drawn without tone
    mapping, so the blue stays blue; the place's fog uses the horizon colour so
    distant land and water melt into it. (drei's physical Sky turns grey-white
    near the horizon, which is all this low camera sees.) */
function GradientSky({ top, horizon, below, sun, sunColor = '#fff2d6', sunDisc = 900, glow = 1 }: {
  top: string; horizon: string; below: string; sun: THREE.Vector3; sunColor?: string
  /** Higher = smaller sun disc. */
  sunDisc?: number
  /** Strength of the halo around the sun. */
  glow?: number
}) {
  const material = useMemo(() => new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    toneMapped: false,
    uniforms: {
      uTop: { value: new THREE.Color(top) },
      uHorizon: { value: new THREE.Color(horizon) },
      uBelow: { value: new THREE.Color(below) },
      uSun: { value: sun.clone().normalize() },
      uSunColor: { value: new THREE.Color(sunColor) },
      uDisc: { value: sunDisc },
      uGlow: { value: glow },
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform vec3 uTop; uniform vec3 uHorizon; uniform vec3 uBelow; uniform vec3 uSun; uniform vec3 uSunColor;
      uniform float uDisc; uniform float uGlow;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        float h = d.y;
        vec3 c = h > 0.0
          ? mix(uHorizon, uTop, pow(clamp(h * 1.6, 0.0, 1.0), 0.6))
          : mix(uHorizon, uBelow, smoothstep(0.0, 0.15, -h));
        float s = max(dot(d, uSun), 0.0);
        c += uSunColor * (smoothstep(0.6, 1.0, pow(s, uDisc)) * 2.0 + (pow(s, 40.0) * 0.18 + pow(s, 6.0) * 0.08) * uGlow);
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  }), [top, horizon, below, sun, sunColor, sunDisc, glow])
  useEffect(() => () => material.dispose(), [material])
  return (
    <mesh material={material} frustumCulled={false} renderOrder={-1}>
      <sphereGeometry args={[5000, 32, 16]} />
    </mesh>
  )
}

function WaterSurface({ t, sun, color, width, length, z = 0, speed = 0.5, distortion = 2.4, normalScale = 1, sunColor = '#fff4e0', reflect = 1 }: {
  t: Time; sun: THREE.Vector3; color: string; width: number; length: number; z?: number
  speed?: number; distortion?: number; normalScale?: number; sunColor?: string
  /** Scales how mirror-like the surface is: below 1 shows more of the water's own colour. */
  reflect?: number
}) {
  const water = useMemo(() => {
    const w = new Water(new THREE.PlaneGeometry(width, length), {
      textureWidth: 1024,
      textureHeight: 1024,
      waterNormals: makeWaterNormals(),
      sunDirection: sun.clone().normalize(),
      sunColor: new THREE.Color(sunColor).getHex(),
      waterColor: new THREE.Color(color).getHex(),
      distortionScale: distortion,
      fog: true,
    })
    w.rotation.x = -Math.PI / 2
    w.position.set(0, 0, z - length / 2 + 20)
    const mat = w.material as THREE.ShaderMaterial
    if (reflect !== 1) {
      mat.fragmentShader = mat.fragmentShader.replace(
        'float reflectance = rf0 + ( 1.0 - rf0 ) * pow( ( 1.0 - theta ), 5.0 );',
        `float reflectance = ( rf0 + ( 1.0 - rf0 ) * pow( ( 1.0 - theta ), 5.0 ) ) * ${reflect.toFixed(3)};`,
      )
    }
    mat.uniforms.size.value = normalScale
    return w
  }, [sun, color, width, length, z, distortion, normalScale, sunColor, reflect])
  useEffect(() => () => {
    water.geometry.dispose()
    ;(water.material as THREE.ShaderMaterial).dispose()
    ;(water.material as THREE.ShaderMaterial).uniforms.normalSampler.value?.dispose()
  }, [water])
  useFrame(() => {
    ;(water.material as THREE.ShaderMaterial).uniforms.time.value = t.current * speed
  })
  return <primitive object={water} />
}

/** A height-field with vertex colours. `height(x, z)` in world units. */
function Terrain({ width, depth, z, segX, segZ, height, color }: {
  width: number; depth: number; z: number; segX: number; segZ: number
  height: (x: number, z: number) => number
  color: (h: number, x: number, z: number) => THREE.Color
}) {
  const geo = useMemo(() => {
    const g = new THREE.PlaneGeometry(width, depth, segX, segZ)
    g.rotateX(-Math.PI / 2)
    g.translate(0, 0, z)
    const pos = g.attributes.position as THREE.BufferAttribute
    const colors = new Float32Array(pos.count * 3)
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), zz = pos.getZ(i)
      const h = height(x, zz)
      pos.setY(i, h)
      const c = color(h, x, zz)
      colors[i * 3] = c.r; colors[i * 3 + 1] = c.g; colors[i * 3 + 2] = c.b
    }
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    g.computeVertexNormals()
    return g
  }, [width, depth, z, segX, segZ, height, color])
  useEffect(() => () => geo.dispose(), [geo])
  return (
    <mesh geometry={geo}>
      <meshStandardMaterial vertexColors roughness={0.95} metalness={0} />
    </mesh>
  )
}

/** Hazy mountain ridges on the horizon (fog does the distance colour). */
function Mountains({ z = -1100, seed = 3, color = '#7f9fae', peak = 160 }: { z?: number; seed?: number; color?: string; peak?: number }) {
  const geo = useMemo(() => {
    const g = new THREE.PlaneGeometry(5200, 500, 220, 6)
    g.rotateX(-Math.PI / 2)
    g.translate(0, 0, z)
    const pos = g.attributes.position as THREE.BufferAttribute
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), zz = pos.getZ(i)
      const back = smooth(z + 250, z - 150, zz) // rises towards the back edge
      const ridge = Math.pow(fbm(x * 0.004 + seed, seed * 3.1, 5), 1.6) * peak
      pos.setY(i, -20 + back * ridge)
    }
    g.computeVertexNormals()
    return g
  }, [z, seed, peak])
  useEffect(() => () => geo.dispose(), [geo])
  return (
    <mesh geometry={geo}>
      <meshStandardMaterial color={color} roughness={1} flatShading />
    </mesh>
  )
}

interface TreeSpot {
  x: number; y: number; z: number; s: number
  /** 0: pine, 1: broadleaf */
  kind: 0 | 1
  /** A forest pine: a tall bare trunk with the crown high above. */
  tall?: boolean
}

/** Bakes a grey "ambient occlusion" shade into a geometry's vertex colours. */
function bakeShade(g: THREE.BufferGeometry, shadeAt: (x: number, y: number, z: number) => number) {
  const pos = g.attributes.position as THREE.BufferAttribute
  const col = new Float32Array(pos.count * 3)
  for (let i = 0; i < pos.count; i++) {
    const v = shadeAt(pos.getX(i), pos.getY(i), pos.getZ(i))
    col[i * 3] = col[i * 3 + 1] = col[i * 3 + 2] = v
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3))
  return g
}

/** A pine crown: four stacked, ragged tiers, darker inside and underneath. Base at y=0, ~4.6 high. */
function makePineGeometry() {
  const tiers: [number, number, number][] = [[1.55, 2.3, 0], [1.25, 2.1, 1.15], [0.92, 1.85, 2.2], [0.55, 1.5, 3.1]]
  const parts = tiers.map(([r, h, y]) => {
    const c = new THREE.ConeGeometry(r, h, 11, 2)
    c.translate(0, y + h / 2, 0)
    return c
  })
  const g = mergeVertices(mergeGeometries(parts))
  const pos = g.attributes.position as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i)
    const r = Math.hypot(x, z)
    if (r < 0.05) continue
    // ragged, drooping branch tips
    const k = 1 + (valueNoise(x * 3.1 + y, z * 3.1) - 0.5) * 0.45
    pos.setXYZ(i, x * k, y - r * 0.12, z * k)
  }
  g.computeVertexNormals()
  return bakeShade(g, (x, y, z) => 0.5 + 0.5 * Math.min(1, Math.hypot(x, z) / 1.1) * (0.75 + 0.25 * (y / 4.6)))
}

/** A broadleaf crown: a lumpy, smooth-shaded ball, darker underneath. Centred on 0, radius ~1.5. */
function makeCrownGeometry() {
  // A big central ball and five smaller ones around and on top: a full,
  // billowy crown like a real oak or maple seen from afar.
  const lobes: [number, number, number, number][] = [
    [0, 0, 0, 1.2], [0.85, -0.2, 0.3, 0.85], [-0.8, -0.15, 0.25, 0.9],
    [0.1, 0.65, -0.1, 0.9], [0.25, -0.1, -0.8, 0.8], [-0.3, 0.1, 0.85, 0.8],
  ]
  const parts = lobes.map(([cx, cy, cz, r], li) => {
    // Detail 2 and shared vertices keep a crown near 1k vertices: forests
    // draw hundreds of them on low-power GPUs.
    const raw = new THREE.IcosahedronGeometry(r, 2)
    raw.deleteAttribute('normal')
    raw.deleteAttribute('uv')
    const b = mergeVertices(raw)
    const pos = b.attributes.position as THREE.BufferAttribute
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i)
      const k = 0.84 + fbm(x * 2.2 + li * 3.1, y * 2.4 + z * 1.9, 3) * 0.32
      pos.setXYZ(i, cx + x * k, cy + (y < -0.25 * r ? y * 0.7 : y) * k, cz + z * k)
    }
    return b
  })
  const g = mergeGeometries(parts)
  g.computeVertexNormals()
  // Darker underneath and inside, sunlit on top.
  return bakeShade(g, (x, y, z) => (0.42 + 0.58 * smooth(-1.3, 1.5, y)) * (0.82 + 0.18 * Math.min(1, Math.hypot(x, y, z) / 1.3)))
}

/** Instanced trees: layered pines and leafy broadleaf crowns, varied greens, each turned and leaning a little. */
function Trees({ spots, trunkColor = '#76573a', slender = 1 }: {
  spots: TreeSpot[]
  trunkColor?: string
  /** Trunk thickness multiplier for tall trees (below 1 = slimmer). */
  slender?: number
}) {
  const trunk = useRef<THREE.InstancedMesh>(null)
  const pine = useRef<THREE.InstancedMesh>(null)
  const round = useRef<THREE.InstancedMesh>(null)
  const pines = useMemo(() => spots.filter((s) => s.kind === 0), [spots])
  const rounds = useMemo(() => spots.filter((s) => s.kind === 1), [spots])
  const pineGeo = useMemo(makePineGeometry, [])
  const crownGeo = useMemo(makeCrownGeometry, [])
  useEffect(() => () => { pineGeo.dispose(); crownGeo.dispose() }, [pineGeo, crownGeo])
  useEffect(() => {
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), c = new THREE.Color()
    const rand = rng(11)
    const turn = () => q.setFromEuler(e.set((rand() - 0.5) * 0.06, rand() * Math.PI * 2, (rand() - 0.5) * 0.06))
    spots.forEach((s, i) => {
      const len = s.tall ? 3.2 : 1
      const thick = s.tall ? slender : 1
      m.compose(new THREE.Vector3(s.x, s.y + 0.9 * len * s.s - 0.1, s.z), q.identity(), new THREE.Vector3(s.s * thick, s.s * len, s.s * thick))
      trunk.current?.setMatrixAt(i, m)
    })
    pines.forEach((s, i) => {
      const lift = s.tall ? 3.9 : 1.1
      turn()
      m.compose(new THREE.Vector3(s.x, s.y + lift * s.s, s.z), q, new THREE.Vector3(s.s, s.s * (0.9 + rand() * 0.35), s.s))
      pine.current?.setMatrixAt(i, m)
      pine.current?.setColorAt(i, c.setHSL(0.31 + rand() * 0.06, 0.45 + rand() * 0.12, 0.27 + rand() * 0.09))
    })
    rounds.forEach((s, i) => {
      turn()
      // A tall forest broadleaf carries a wide crown high on its long trunk.
      const lift = s.tall ? 6.9 : 3.1
      const wide = s.tall ? 2.1 : 1.25
      m.compose(new THREE.Vector3(s.x, s.y + lift * s.s, s.z), q, new THREE.Vector3(s.s * wide, s.s * (1 + rand() * 0.25), s.s * wide))
      round.current?.setMatrixAt(i, m)
      round.current?.setColorAt(i, c.setHSL(0.24 + rand() * 0.07, 0.5 + rand() * 0.14, 0.36 + rand() * 0.1))
    })
    // Placed after the mesh may already have been drawn once: the culling
    // bounds three.js keeps for an instanced mesh are computed once and then
    // reused, so recompute them now or the whole set can be skipped as
    // off-screen (tree trunks vanished this way, leaving the crowns floating).
    for (const r of [trunk, pine, round]) {
      if (!r.current) continue
      r.current.instanceMatrix.needsUpdate = true
      if (r.current.instanceColor) r.current.instanceColor.needsUpdate = true
      r.current.computeBoundingSphere()
      r.current.computeBoundingBox()
    }
  }, [spots, pines, rounds])
  return (
    <>
      <instancedMesh ref={trunk} args={[undefined, undefined, spots.length]}>
        <cylinderGeometry args={[0.13, 0.22, 1.8, 9]} />
        <meshStandardMaterial color={trunkColor} roughness={1} />
      </instancedMesh>
      {pines.length > 0 && (
        <instancedMesh ref={pine} args={[pineGeo, undefined, pines.length]}>
          <meshStandardMaterial vertexColors roughness={0.92} />
        </instancedMesh>
      )}
      {rounds.length > 0 && (
        <instancedMesh ref={round} args={[crownGeo, undefined, rounds.length]}>
          <meshStandardMaterial vertexColors roughness={0.9} />
        </instancedMesh>
      )}
    </>
  )
}

/** Low leafy bushes on the forest floor (the broadleaf crown shape, sat on the ground). */
function Bushes({ spots }: { spots: RockSpot[] }) {
  const ref = useRef<THREE.InstancedMesh>(null)
  const geo = useMemo(makeCrownGeometry, [])
  useEffect(() => () => geo.dispose(), [geo])
  useEffect(() => {
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), c = new THREE.Color()
    const rand = rng(41)
    spots.forEach((b, i) => {
      q.setFromEuler(e.set(0, rand() * Math.PI * 2, 0))
      m.compose(new THREE.Vector3(b.x, b.y + b.s * 0.55, b.z), q, new THREE.Vector3(b.s * 1.2, b.s * 0.8, b.s * 1.2))
      ref.current?.setMatrixAt(i, m)
      ref.current?.setColorAt(i, c.setHSL(0.25 + rand() * 0.06, 0.5 + rand() * 0.12, 0.3 + rand() * 0.1))
    })
    if (ref.current) {
      ref.current.instanceMatrix.needsUpdate = true
      if (ref.current.instanceColor) ref.current.instanceColor.needsUpdate = true
      ref.current.computeBoundingSphere()
      ref.current.computeBoundingBox()
    }
  }, [spots])
  return (
    <instancedMesh ref={ref} args={[geo, undefined, spots.length]}>
      <meshStandardMaterial vertexColors roughness={0.9} />
    </instancedMesh>
  )
}

interface RockSpot { x: number; y: number; z: number; s: number }

/** Instanced boulders: lumpy, flattened stones in greys and browns, some mossy on top. */
function Rocks({ spots, moss = 0.3 }: { spots: RockSpot[]; moss?: number }) {
  const ref = useRef<THREE.InstancedMesh>(null)
  const geo = useMemo(() => {
    const base = new THREE.DodecahedronGeometry(1, 2)
    base.deleteAttribute('normal')
    base.deleteAttribute('uv')
    const g = mergeVertices(base)
    const pos = g.attributes.position as THREE.BufferAttribute
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i)
      const k = 0.75 + fbm(x * 1.6 + 7, y * 1.6 + z * 1.3, 3) * 0.55
      pos.setXYZ(i, x * k * 1.2, y * k * 0.62, z * k)
    }
    g.computeVertexNormals()
    // mossy green on top, grey stone on the sides
    const col = new Float32Array(pos.count * 3)
    const stone = new THREE.Color('#ffffff'), green = new THREE.Color('#7f9a52')
    for (let i = 0; i < pos.count; i++) {
      const c = stone.clone().lerp(green, smooth(0.25, 0.55, pos.getY(i)) * moss * 2)
      const ao = 0.55 + 0.45 * smooth(-0.6, 0.4, pos.getY(i))
      col[i * 3] = c.r * ao; col[i * 3 + 1] = c.g * ao; col[i * 3 + 2] = c.b * ao
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3))
    return g
  }, [moss])
  useEffect(() => () => geo.dispose(), [geo])
  useEffect(() => {
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), c = new THREE.Color()
    const rand = rng(13)
    spots.forEach((s, i) => {
      q.setFromEuler(e.set((rand() - 0.5) * 0.3, rand() * Math.PI * 2, (rand() - 0.5) * 0.3))
      m.compose(new THREE.Vector3(s.x, s.y, s.z), q, new THREE.Vector3(s.s, s.s * (0.8 + rand() * 0.5), s.s))
      ref.current?.setMatrixAt(i, m)
      ref.current?.setColorAt(i, c.setHSL(0.08 + rand() * 0.04, 0.08 + rand() * 0.08, 0.36 + rand() * 0.16))
    })
    if (ref.current) {
      ref.current.instanceMatrix.needsUpdate = true
      if (ref.current.instanceColor) ref.current.instanceColor.needsUpdate = true
      ref.current.computeBoundingSphere()
      ref.current.computeBoundingBox()
    }
  }, [spots])
  return (
    <instancedMesh ref={ref} args={[geo, undefined, spots.length]}>
      <meshStandardMaterial vertexColors roughness={0.95} />
    </instancedMesh>
  )
}

/** Leaves drifting down through the air, turning as they fall; frozen while paused. */
function FallingLeaves({ t, count = 70, box }: { t: Time; count?: number; box: { x: number; top: number; zNear: number; zFar: number; ground: number } }) {
  const ref = useRef<THREE.InstancedMesh>(null)
  const leaves = useMemo(() => {
    const rand = rng(91)
    return Array.from({ length: count }, () => ({
      x: (rand() - 0.5) * 2 * box.x,
      z: box.zNear - rand() * (box.zNear - box.zFar),
      phase: rand() * 100,
      speed: 0.35 + rand() * 0.35,
      spin: 0.6 + rand() * 1.4,
      sway: 0.4 + rand() * 0.8,
    }))
  }, [count, box])
  useEffect(() => {
    const c = new THREE.Color(), rand = rng(93)
    const tints = ['#d9a441', '#c9772e', '#a8b545', '#b35a2a', '#e0c060']
    leaves.forEach((_, i) => ref.current?.setColorAt(i, c.set(tints[Math.floor(rand() * tints.length)])))
    if (ref.current?.instanceColor) ref.current.instanceColor.needsUpdate = true
  }, [leaves])
  const m = useMemo(() => new THREE.Matrix4(), [])
  const q = useMemo(() => new THREE.Quaternion(), [])
  const e = useMemo(() => new THREE.Euler(), [])
  const v = useMemo(() => new THREE.Vector3(), [])
  const one = useMemo(() => new THREE.Vector3(1, 1, 1), [])
  useFrame(() => {
    const mesh = ref.current
    if (!mesh) return
    const span = box.top - box.ground
    leaves.forEach((l, i) => {
      const k = t.current + l.phase
      const fall = (k * l.speed) % span
      v.set(l.x + Math.sin(k * l.sway) * 0.8, box.top - fall, l.z + Math.cos(k * l.sway * 0.7) * 0.4)
      q.setFromEuler(e.set(k * l.spin, k * l.spin * 0.6, Math.sin(k) * 0.8))
      mesh.setMatrixAt(i, m.compose(v, q, one))
    })
    mesh.instanceMatrix.needsUpdate = true
  })
  return (
    <instancedMesh ref={ref} args={[undefined, undefined, count]} frustumCulled={false}>
      <planeGeometry args={[0.26, 0.18]} />
      <meshStandardMaterial side={THREE.DoubleSide} roughness={0.8} />
    </instancedMesh>
  )
}

/** Soft beams of sunlight slanting down between the trees. */
function LightShafts({ beams }: { beams: { x: number; z: number; w: number }[] }) {
  const tex = useMemo(() => {
    const c = document.createElement('canvas')
    c.width = 64; c.height = 256
    const g = c.getContext('2d')!
    const across = g.createLinearGradient(0, 0, 64, 0)
    across.addColorStop(0, 'rgba(255,248,220,0)')
    across.addColorStop(0.5, 'rgba(255,248,220,1)')
    across.addColorStop(1, 'rgba(255,248,220,0)')
    g.fillStyle = across
    g.fillRect(0, 0, 64, 256)
    // fade out towards the ground
    g.globalCompositeOperation = 'destination-in'
    const down = g.createLinearGradient(0, 0, 0, 256)
    down.addColorStop(0, 'rgba(0,0,0,0.9)')
    down.addColorStop(0.7, 'rgba(0,0,0,0.35)')
    down.addColorStop(1, 'rgba(0,0,0,0)')
    g.fillStyle = down
    g.fillRect(0, 0, 64, 256)
    const t = new THREE.CanvasTexture(c)
    t.colorSpace = THREE.SRGBColorSpace
    return t
  }, [])
  useEffect(() => () => tex.dispose(), [tex])
  return (
    <>
      {beams.map((b, i) => (
        <mesh key={i} position={[b.x, 9, b.z]} rotation={[0, 0, -0.42]} renderOrder={5}>
          <planeGeometry args={[b.w, 26]} />
          <meshBasicMaterial map={tex} transparent opacity={0.32} blending={THREE.AdditiveBlending} depthWrite={false} depthTest={false} side={THREE.DoubleSide} />
        </mesh>
      ))}
    </>
  )
}

/** Wind-blown grass blades (instanced), with a few flowers among them. */
function Grass({ t, count, area, heightAt, keep, tall = 1, flowers: withFlowers = true, hue = 0.24, light = 0.55 }: {
  t: Time; count: number; area: { x: number; zNear: number; zFar: number }
  heightAt: (x: number, z: number) => number
  /** Where blades may grow (e.g. not in the river); others are retried elsewhere. */
  keep?: (x: number, z: number) => boolean
  /** Blade height multiplier: reeds and ferns are taller than lawn grass. */
  tall?: number
  flowers?: boolean
  hue?: number
  light?: number
}) {
  const ref = useRef<THREE.InstancedMesh>(null)
  const flowers = useRef<THREE.InstancedMesh>(null)
  const flowerCount = withFlowers ? Math.round(count / 18) : 0
  const uTime = useMemo(() => ({ value: 0 }), [])
  const blade = useMemo(() => {
    // A tapered blade, 4 segments high, with a dark-to-light colour gradient.
    const g = new THREE.BufferGeometry()
    const rows = 4, pos: number[] = [], col: number[] = [], idx: number[] = []
    const base = new THREE.Color('#3b7524'), tip = new THREE.Color('#bde27a')
    for (let r = 0; r <= rows; r++) {
      const y = r / rows, w = 0.05 * (1 - y * 0.9)
      pos.push(-w, y, 0, w, y, 0)
      const c = base.clone().lerp(tip, y)
      col.push(c.r, c.g, c.b, c.r, c.g, c.b)
      if (r < rows) {
        const i = r * 2
        idx.push(i, i + 1, i + 2, i + 1, i + 3, i + 2)
      }
    }
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3))
    g.setIndex(idx)
    g.computeVertexNormals()
    return g
  }, [])
  const material = useMemo(() => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, roughness: 0.8 })
    m.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = uTime
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
           #ifdef USE_INSTANCING
             vec2 root = vec2(instanceMatrix[3][0], instanceMatrix[3][2]);
           #else
             vec2 root = vec2(0.0);
           #endif
           float bend = position.y * position.y;
           float gust = sin(uTime * 1.3 + root.x * 0.35 + root.y * 0.22) + 0.5 * sin(uTime * 2.7 + root.x * 0.9);
           transformed.x += gust * 0.16 * bend;
           transformed.z += cos(uTime * 1.1 + root.y * 0.4) * 0.08 * bend;`,
        )
    }
    return m
  }, [uTime])
  useEffect(() => () => { blade.dispose(); material.dispose() }, [blade, material])

  useEffect(() => {
    const rand = rng(5)
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), c = new THREE.Color()
    const spot = (near: number) => {
      // More blades close to the camera, where they are big on screen.
      for (let tries = 0; tries < 12; tries++) {
        const z = area.zNear - Math.pow(rand(), near) * (area.zNear - area.zFar)
        const spread = area.x * (0.35 + 0.65 * ((area.zNear - z) / (area.zNear - area.zFar)))
        const x = (rand() - 0.5) * 2 * spread
        if (!keep || keep(x, z)) return [x, z]
      }
      return null
    }
    for (let i = 0; i < count; i++) {
      const p = spot(1.6)
      const h = (0.45 + rand() * 0.55) * tall
      q.setFromEuler(e.set(0, rand() * Math.PI, (rand() - 0.5) * 0.25))
      if (p) m.compose(new THREE.Vector3(p[0], heightAt(p[0], p[1]) - 0.02, p[1]), q, new THREE.Vector3(1 + (tall - 1) * 0.4, h, 1))
      else m.makeScale(0, 0, 0)
      ref.current?.setMatrixAt(i, m)
      ref.current?.setColorAt(i, c.setHSL(hue + rand() * 0.06, 0.5, light + rand() * 0.25))
    }
    const petals = ['#f27c9b', '#ffd34e', '#ffffff', '#b18cf2', '#ff9f5a']
    for (let i = 0; i < flowerCount; i++) {
      const p = spot(1) ?? [0, area.zFar]
      const z = p[1]
      const x = p[0]
      m.compose(new THREE.Vector3(x, heightAt(x, z) + 0.42 + rand() * 0.2, z), q.identity(), new THREE.Vector3(1, 1, 1))
      flowers.current?.setMatrixAt(i, m)
      flowers.current?.setColorAt(i, c.set(petals[i % petals.length]))
    }
    for (const r of [ref, flowers]) {
      if (!r.current) continue
      r.current.instanceMatrix.needsUpdate = true
      if (r.current.instanceColor) r.current.instanceColor.needsUpdate = true
      r.current.computeBoundingSphere()
      r.current.computeBoundingBox()
    }
  }, [count, flowerCount, area, heightAt, keep, tall, hue, light])

  useFrame(() => { uTime.value = t.current })
  return (
    <>
      <instancedMesh ref={ref} args={[blade, material, count]} frustumCulled={false} />
      {flowerCount > 0 && <instancedMesh ref={flowers} args={[undefined, undefined, flowerCount]}>
        <icosahedronGeometry args={[0.07, 1]} />
        <meshStandardMaterial roughness={0.6} />
      </instancedMesh>}
    </>
  )
}

/** Vertex-coloured geometry helper: paints every vertex of `g` one colour, or a
    gradient along y (from `bottom` at y0 to `top` at y1). */
function paint(g: THREE.BufferGeometry, bottom: string, top = bottom, y0 = 0, y1 = 1) {
  const a = new THREE.Color(bottom), b = new THREE.Color(top), c = new THREE.Color()
  const pos = g.attributes.position as THREE.BufferAttribute
  const col = new Float32Array(pos.count * 3)
  for (let i = 0; i < pos.count; i++) {
    c.copy(a).lerp(b, THREE.MathUtils.clamp((pos.getY(i) - y0) / (y1 - y0 || 1), 0, 1))
    col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3))
  if (g.index) return g.toNonIndexed()
  return g
}

const stem = (h: number) => paint(new THREE.CylinderGeometry(0.008, 0.012, h, 4, 1).translate(0, h / 2, 0), '#3f7a2a', '#5f9a3a', 0, h)

/** A white daisy: petal disc with a yellow heart, on a stem. Base at y=0. */
function makeDaisyGeometry() {
  const parts: THREE.BufferGeometry[] = [stem(0.42)]
  for (let k = 0; k < 11; k++) {
    const a = (k / 11) * Math.PI * 2
    const petal = new THREE.PlaneGeometry(0.032, 0.11).translate(0, 0.07, 0).rotateX(-Math.PI / 2 + 0.25).rotateY(a)
    parts.push(paint(petal.translate(0, 0.42, 0), '#ffffff'))
  }
  parts.push(paint(new THREE.SphereGeometry(0.03, 6, 4).scale(1, 0.55, 1).translate(0, 0.43, 0), '#f2b81f'))
  return mergeGeometries(parts.map((g) => (g.index ? g.toNonIndexed() : g)))
}

/** A lupine: a tapering spike of small purple florets, lighter towards the tip. */
function makeLupineGeometry() {
  const parts: THREE.BufferGeometry[] = [stem(0.5)]
  const n = 13
  for (let k = 0; k < n; k++) {
    const f = k / (n - 1)
    const y = 0.42 + f * 0.5
    const r = 0.055 * (1 - f * 0.65)
    const a = k * 2.4
    const bead = new THREE.IcosahedronGeometry(r, 0).translate(Math.cos(a) * r * 0.9, y, Math.sin(a) * r * 0.9)
    parts.push(paint(bead, '#8a6ee6', '#d4c6fa', 0.42, 0.92))
  }
  return mergeGeometries(parts.map((g) => (g.index ? g.toNonIndexed() : g)))
}

/** A buttercup: a small golden cup on a stem. */
function makeButtercupGeometry() {
  const parts: THREE.BufferGeometry[] = [stem(0.34)]
  parts.push(paint(new THREE.SphereGeometry(0.045, 7, 4, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2).rotateX(Math.PI).translate(0, 0.37, 0), '#e9b40f', '#ffd84a', 0.33, 0.37))
  return mergeGeometries(parts.map((g) => (g.index ? g.toNonIndexed() : g)))
}

/** Wind sway for instanced plants, the same gusts as the grass. */
function swayMaterial(uTime: { value: number }, amount: number) {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, roughness: 0.75 })
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uTime
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
         #ifdef USE_INSTANCING
           vec2 root = vec2(instanceMatrix[3][0], instanceMatrix[3][2]);
         #else
           vec2 root = vec2(0.0);
         #endif
         float bend = position.y * position.y;
         float gust = sin(uTime * 1.3 + root.x * 0.35 + root.y * 0.22) + 0.5 * sin(uTime * 2.7 + root.x * 0.9);
         transformed.x += gust * ${amount.toFixed(3)} * bend;`,
      )
  }
  return m
}

/** Wildflowers: white daisies, purple lupine spikes and golden buttercups,
    densest near the viewer. `mix` = share of [daisy, lupine, buttercup]. */
function Wildflowers({ t, count, area, heightAt, keep, mix = [0.5, 0.3, 0.2], seed = 9, scale = 1 }: {
  t: Time; count: number; area: { x: number; zNear: number; zFar: number }
  heightAt: (x: number, z: number) => number
  keep?: (x: number, z: number) => boolean
  mix?: [number, number, number]
  seed?: number
  scale?: number
}) {
  const uTime = useMemo(() => ({ value: 0 }), [])
  const geos = useMemo(() => [makeDaisyGeometry(), makeLupineGeometry(), makeButtercupGeometry()], [])
  const material = useMemo(() => swayMaterial(uTime, 0.22), [uTime])
  useEffect(() => () => { geos.forEach((g) => g.dispose()); material.dispose() }, [geos, material])
  const counts = useMemo(() => mix.map((f) => Math.round(count * f)), [count, mix])
  const refs = [useRef<THREE.InstancedMesh>(null), useRef<THREE.InstancedMesh>(null), useRef<THREE.InstancedMesh>(null)]
  useEffect(() => {
    const rand = rng(seed)
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), c = new THREE.Color()
    const spot = () => {
      for (let tries = 0; tries < 12; tries++) {
        const z = area.zNear - Math.pow(rand(), 1.5) * (area.zNear - area.zFar)
        const spread = area.x * (0.35 + 0.65 * ((area.zNear - z) / (area.zNear - area.zFar)))
        const x = (rand() - 0.5) * 2 * spread
        if (!keep || keep(x, z)) return [x, z]
      }
      return null
    }
    counts.forEach((n, kind) => {
      const mesh = refs[kind].current
      if (!mesh) return
      for (let i = 0; i < n; i++) {
        // Flowers grow in drifts: each one is placed near the previous one half the time.
        const p = spot()
        const k = (0.75 + rand() * 0.6) * scale * (kind === 0 ? 1.45 : kind === 1 ? 1.05 : 1.2)
        q.setFromEuler(e.set((rand() - 0.5) * 0.25, rand() * Math.PI * 2, (rand() - 0.5) * 0.25))
        if (p) m.compose(new THREE.Vector3(p[0], heightAt(p[0], p[1]) - 0.03, p[1]), q, new THREE.Vector3(k, k, k))
        else m.makeScale(0, 0, 0)
        mesh.setMatrixAt(i, m)
        mesh.setColorAt(i, c.setScalar(0.88 + rand() * 0.12))
      }
      mesh.instanceMatrix.needsUpdate = true
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [counts, area, heightAt, keep, seed, scale])
  useFrame(() => { uTime.value = t.current })
  return (
    <>
      {counts.map((n, kind) => n > 0 && (
        <instancedMesh key={kind} ref={refs[kind]} args={[geos[kind], material, n]} frustumCulled={false} />
      ))}
    </>
  )
}

interface Puff { x: number; y: number; z: number; s: number; tex: number; tint: number; color?: string; fog?: boolean }

/** Billboard cloud puffs drifting slowly away (and wrapping round). */
function CloudField({ t, puffs, drift = 1.2, range }: { t: Time; puffs: Puff[]; drift?: number; range: [number, number] }) {
  const textures = useMemo(() => [11, 23, 37, 51].map(makeCloudTexture), [])
  useEffect(() => () => textures.forEach((x) => x.dispose()), [textures])
  const group = useRef<THREE.Group>(null)
  useFrame(() => {
    const g = group.current
    if (!g) return
    const [near, far] = range
    const span = near - far
    g.children.forEach((child, i) => {
      const p = puffs[i]
      let z = p.z - t.current * drift
      z = far + ((((z - far) % span) + span) % span)
      child.position.set(p.x, p.y, z)
    })
  })
  return (
    <group ref={group}>
      {puffs.map((p, i) => (
        <sprite key={i} scale={[p.s, p.s * 0.6, 1]} position={[p.x, p.y, p.z]}>
          <spriteMaterial map={textures[p.tex]} transparent depthWrite={false} color={p.color ? new THREE.Color(p.color).multiplyScalar(p.tint) : new THREE.Color().setScalar(p.tint)} fog={p.fog ?? true} />
        </sprite>
      ))}
    </group>
  )
}

// ── the four places ────────────────────────────────────────────────────────

/** A river (open valley, far mountains) or a forest path (tall pines close on
    both sides, misty, no water). The leaves travel along it to the horizon. */
/** The river's (or path's) centre line at depth z: straight near the viewer, gently winding further off. */
const meanderAt = (z: number) => Math.sin(z * 0.012) * 2.5 * smooth(-30, -160, z)

function StreamWorld({ t, forest = false }: { t: Time; forest?: boolean }) {
  const sun = useMemo(() => (forest ? sunDir(30, 160) : sunDir(24, 205)), [forest])
  const half = forest ? 2.9 : 4.2
  const height = useMemo(() => {
    return (x: number, z: number) => {
      const d = Math.abs(x - meanderAt(z))
      const bank = smooth(half, half * 2, d) * (1.1 + fbm(x * 0.08, z * 0.08) * 1.6)
      const hills = smooth(20, 90, d) * fbm(x * 0.015 + 4, z * 0.015) * (forest ? 14 : 26)
      // The forest path is dry ground at eye level; the river bed sits under the water.
      if (forest) return bank * 0.5 + hills + fbm(x * 0.5, z * 0.5) * 0.12
      return bank + hills - 0.55 + (d < half ? -0.4 : 0)
    }
  }, [half, forest])
  const color = useMemo(() => {
    const mud = new THREE.Color(forest ? '#5a4a34' : '#7d6c4c')
    const grass = new THREE.Color(forest ? '#5b9a38' : '#7cbf4a')
    const dark = new THREE.Color(forest ? '#3f7a2a' : '#56963a')
    // A sunlit sandy path, warm where the light falls.
    const dirt = new THREE.Color('#d2b483'), litter = new THREE.Color('#bf9358')
    const pebble = new THREE.Color('#9d927c'), wetPebble = new THREE.Color('#6b6352')
    return (h: number, x: number, z: number) => {
      if (forest) {
        // a packed-earth path with fallen leaves, fading into moss at its edges
        const d = Math.abs(x - meanderAt(z)) + (fbm(x * 0.3, z * 0.3) - 0.5) * 1.6
        const path = dirt.clone().lerp(litter, smooth(0.55, 0.8, fbm(x * 0.9, z * 0.9)) * 0.6)
        const moss = grass.clone().lerp(dark, fbm(x * 0.05, z * 0.05) * 0.9)
        return path.lerp(moss, smooth(half * 0.6, half * 1.3, d))
      }
      // pebbly banks, wet and dark at the waterline, then grass
      if (h < 0.05) return wetPebble.clone().lerp(mud, fbm(x * 1.5, z * 1.5) * 0.6)
      if (h < 0.45) return pebble.clone().lerp(wetPebble, fbm(x * 2.2, z * 2.2) * 0.5).lerp(grass, smooth(0.25, 0.45, h))
      return grass.clone().lerp(dark, fbm(x * 0.05, z * 0.05) * 0.9)
    }
  }, [forest, half])
  const trees = useMemo(() => {
    const meander = meanderAt
    const rand = rng(forest ? 27 : 21), out: TreeSpot[] = []
    const n = forest ? 1150 : 240
    for (let i = 0; i < n; i++) {
      const z = (forest ? -4 : -10) - Math.pow(rand(), forest ? 1.1 : 0.8) * (forest ? 300 : 420)
      const side = rand() < 0.5 ? -1 : 1
      // Forest: rows of trunks lining the path, the wood thick behind them so
      // no open field shows through.
      const d = forest ? half + 1.4 + Math.pow(rand(), 1.5) * (z > -40 ? 48 : 70) : 8 + rand() * (z > -60 ? 22 : 70)
      const x = meander(z) + side * d
      const s = forest ? 1.25 + rand() * 0.7 : 0.85 + rand() * 0.9
      // The forest is all tall broadleaf trees (slender straight trunks, crowns
      // meeting overhead); the river has leafy trees and a few pines.
      const kind = forest ? 1 : rand() < 0.35 ? 0 : 1
      out.push({ x, y: height(x, z), z, s, kind, tall: forest })
    }
    return out
  }, [height, forest, half])
  // Undergrowth: leafy bushes between the trunks (forest only).
  const bushes = useMemo(() => {
    if (!forest) return []
    const rand = rng(39), out: RockSpot[] = []
    for (let i = 0; i < 220; i++) {
      // Kept back from the path and out of the near foreground, so the
      // flowers along the path stay in view.
      const z = -10 - Math.pow(rand(), 1.1) * 150
      const d = half + 3 + rand() * (z > -30 ? 12 : 30)
      const x = meanderAt(z) + (rand() < 0.5 ? -1 : 1) * d
      out.push({ x, y: height(x, z), z, s: 0.35 + rand() * 0.45 })
    }
    return out
  }, [height, forest, half])
  // Boulders along the banks (and a few in the water), or mossy stones beside the path.
  const rocks = useMemo(() => {
    const rand = rng(forest ? 33 : 35), out: RockSpot[] = []
    for (let i = 0; i < (forest ? 46 : 90); i++) {
      const z = -4 - Math.pow(rand(), 1.4) * 140
      const inWater = !forest && rand() < 0.4
      const d = inWater ? rand() * half * 0.8 : half + (forest ? 0.6 : -0.3) + rand() * (forest ? 5 : 2.6)
      const x = meanderAt(z) + (rand() < 0.5 ? -1 : 1) * d
      const sz = (inWater ? 0.3 : 0.3) + rand() * (forest ? 0.7 : 0.8)
      // Stones in the stream show their rounded backs above the water.
      out.push({ x, y: inWater ? -0.5 + sz * 0.35 : height(x, z) - sz * 0.25, z, s: sz })
    }
    return out
  }, [height, forest, half])
  const off = useMemo(() => (min: number, max = Infinity) => (x: number, z: number) => {
    const d = Math.abs(x - meanderAt(z))
    return d > min && d < max
  }, [])
  const keepGrass = useMemo(() => off(half + 0.7), [off, half])
  const keepReeds = useMemo(() => off(half + 0.15, half + 1.5), [off, half])
  const keepFerns = useMemo(() => off(half * 0.85), [off, half])
  const grassArea = useMemo(() => ({ x: 16, zNear: -2, zFar: -48 }), [])
  const flowerArea = useMemo(() => ({ x: 14, zNear: -2, zFar: -40 }), [])
  const keepFlowers = useMemo(() => off(half + (forest ? 0.4 : 0.9)), [off, half, forest])
  const reedArea = useMemo(() => ({ x: 8, zNear: -2, zFar: -60 }), [])
  const leafBox = useMemo(() => ({ x: 7, top: 9, zNear: -3, zFar: -32, ground: 0 }), [])
  const clouds = useMemo(() => {
    const rand = rng(43), out: Puff[] = []
    for (let i = 0; i < 26; i++) {
      out.push({
        x: (rand() - 0.5) * 2600, y: 220 + rand() * 160, z: -700 - rand() * 1800,
        s: 260 + rand() * 300, tex: Math.floor(rand() * 4), tint: 0.92 + rand() * 0.08,
      })
    }
    return out
  }, [])
  return (
    <>
      {forest
        ? <fog attach="fog" args={['#e4ebc6', 18, 170]} />
        : <fog attach="fog" args={['#d4ebfb', 70, 1000]} />}
      {forest
        ? <GradientSky top="#9cc9e8" horizon="#eef2d2" below="#7a9a58" sun={sun} sunColor="#fff0c0" />
        : <GradientSky top="#2b7de0" horizon="#d4ebfb" below="#9fc2a0" sun={sun} />}
      {forest
        ? <Lights sun={sun} sunColor="#ffe6b0" intensity={2.2} hemi={1.3} sky="#f4f8e2" ground="#7aa850" />
        : <Lights sun={sun} sunColor="#fff2d4" intensity={1.75} hemi={1.0} sky="#e0f0ff" ground="#7aa84e" />}
      {!forest && (
        <WaterSurface t={t} sun={sun} color="#2a76a6" width={80} length={1400} speed={0.6} distortion={1.1} normalScale={3.2} />
      )}
      <Terrain width={900} depth={1100} z={-530} segX={240} segZ={300} height={height} color={color} />
      {forest ? <Trees spots={trees} trunkColor="#96806a" slender={0.6} /> : <Trees spots={trees} />}
      {forest && <Bushes spots={bushes} />}
      <Rocks spots={rocks} moss={forest ? 0.8 : 0.25} />
      {forest ? (
        <>
          <Grass t={t} count={4200} area={grassArea} heightAt={height} keep={keepFerns} tall={1.1} flowers={false} hue={0.25} light={0.45} />
          <Wildflowers t={t} count={1300} area={flowerArea} heightAt={height} keep={keepFlowers} mix={[0.55, 0.3, 0.15]} seed={17} />
          <FallingLeaves t={t} box={leafBox} />
          <LightShafts beams={[{ x: -7, z: -20, w: 3 }, { x: 3, z: -30, w: 4.5 }, { x: -1, z: -46, w: 5 }, { x: 10, z: -58, w: 6 }, { x: -12, z: -40, w: 4 }, { x: 6, z: -75, w: 7 }]} />
        </>
      ) : (
        <>
          <Grass t={t} count={4500} area={grassArea} heightAt={height} keep={keepGrass} flowers={false} />
          <Wildflowers t={t} count={1500} area={flowerArea} heightAt={height} keep={keepFlowers} mix={[0.6, 0.2, 0.2]} seed={13} />
          <Grass t={t} count={1100} area={reedArea} heightAt={height} keep={keepReeds} tall={2.3} flowers={false} hue={0.19} light={0.42} />
          <CloudField t={t} puffs={clouds} drift={1.5} range={[-600, -2600]} />
          <Mountains z={-1150} seed={2} peak={190} />
        </>
      )}
    </>
  )
}

function OceanWorld({ t }: { t: Time }) {
  // A low sunset sun ahead and a little to the left, laying a path of light on the sea.
  const sun = useMemo(() => sunDir(3.5, 197), [])
  const sunsetClouds = useMemo(() => {
    const rand = rng(29), out: Puff[] = []
    const tints = ['#ffd6bf', '#ffe4c2', '#f6c6d3', '#fff3e2']
    const toSun = new THREE.Vector3(sun.x, 0, sun.z).normalize()
    for (let i = 0; out.length < 22 && i < 200; i++) {
      const x = (rand() - 0.5) * 9000, y = 380 + rand() * 1100, z = -3500 - rand() * 4200
      // Keep the sun and the sky just above it clear.
      const dir = new THREE.Vector3(x, 0, z).normalize()
      if (dir.dot(toSun) > 0.97 && y < 1100) continue
      out.push({
        x, y, z, s: 600 + rand() * 900, tex: Math.floor(rand() * 4), tint: 0.96 + rand() * 0.04,
        color: tints[out.length % tints.length], fog: false,
      })
    }
    return out
  }, [sun])
  const island = useMemo(() => {
    const g = new THREE.SphereGeometry(1, 48, 16, 0, Math.PI * 2, 0, Math.PI / 2)
    const pos = g.attributes.position as THREE.BufferAttribute
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i)
      pos.setY(i, y * (0.6 + fbm(x * 3 + 2, z * 3) * 0.8))
    }
    g.computeVertexNormals()
    return g
  }, [])
  useEffect(() => () => island.dispose(), [island])
  return (
    <>
      <fog attach="fog" args={['#f4d2ae', 1500, 9500]} />
      <GradientSky top="#2558c4" horizon="#ffcb8e" below="#1f5f8c" sun={sun} sunColor="#ffd98f" sunDisc={260} glow={2.2} />
      <Lights sun={sun} sunColor="#ffc98a" intensity={1.7} hemi={0.85} sky="#ffe0c0" ground="#2f5c6a" />
      <WaterSurface t={t} sun={sun} color="#1d6fa8" width={9000} length={9000} speed={0.8} distortion={2.2} normalScale={1.8} sunColor="#ffcf7a" reflect={0.62} />
      <CloudField t={t} puffs={sunsetClouds} drift={4} range={[-3000, -8000]} />
      <mesh geometry={island} position={[-520, -6, -1900]} scale={[260, 90, 160]}>
        <meshStandardMaterial color="#6fae4a" roughness={0.95} />
      </mesh>
      <mesh geometry={island} position={[380, -4, -2600]} scale={[140, 40, 90]}>
        <meshStandardMaterial color="#7bb655" roughness={0.95} />
      </mesh>
    </>
  )
}

function SkyWorld({ t }: { t: Time }) {
  const sun = useMemo(() => sunDir(30, 200), [])
  const puffs = useMemo(() => {
    const rand = rng(31), out: Puff[] = []
    const n = 340
    for (let i = 0; i < n; i++) {
      const z = 40 - rand() * 2400
      const far = Math.min(1, -z / 2400)
      out.push({
        x: (rand() - 0.5) * (300 + far * 3600),
        y: -70 + rand() * 26 - far * 30,
        z,
        s: 60 + rand() * 90 + far * 260,
        tex: Math.floor(rand() * 4),
        tint: 0.82 + rand() * 0.18,
      })
    }
    // a few towering clouds far off
    for (let i = 0; i < 10; i++) {
      const z = -900 - rand() * 1200
      out.push({ x: (rand() - 0.5) * 2600, y: -20 + rand() * 60, z, s: 380 + rand() * 300, tex: Math.floor(rand() * 4), tint: 0.95 })
    }
    return out
  }, [])
  return (
    <>
      <fog attach="fog" args={['#c9e2f5', 500, 3200]} />
      <GradientSky top="#2c74cf" horizon="#c9e2f5" below="#e9f2f8" sun={sun} />
      <Lights sun={sun} intensity={1.3} hemi={0.75} />
      <CloudField t={t} puffs={puffs} drift={6} range={[60, -2400]} />
    </>
  )
}

function MeadowWorld({ t }: { t: Time }) {
  const sun = useMemo(() => sunDir(32, 150), [])
  const height = useMemo(() => (x: number, z: number) => {
    const dist = smooth(-6, -140, z)
    return fbm(x * 0.02 + 9, z * 0.02) * 9 * dist + fbm(x * 0.12, z * 0.12) * 0.35 - 0.2
  }, [])
  const color = useMemo(() => {
    const a = new THREE.Color('#6da544'), b = new THREE.Color('#4c8132'), c = new THREE.Color('#a7b85a')
    return (h: number, x: number, z: number) => {
      const n = fbm(x * 0.04, z * 0.04)
      return a.clone().lerp(b, n).lerp(c, smooth(0.55, 0.8, fbm(x * 0.01 + 3, z * 0.01)) * 0.5)
    }
  }, [])
  const trees = useMemo(() => {
    const rand = rng(41), out: TreeSpot[] = []
    for (let i = 0; i < 90; i++) {
      const z = -70 - rand() * 420
      const x = (rand() - 0.5) * (200 + -z * 1.4)
      out.push({ x, y: height(x, z), z, s: 1 + rand() * 1.2, kind: rand() < 0.35 ? 0 : 1 })
    }
    return out
  }, [height])
  const area = useMemo(() => ({ x: 9, zNear: -1.2, zFar: -26 }), [])
  return (
    <>
      <fog attach="fog" args={['#cce6f5', 80, 1000]} />
      <GradientSky top="#3a84d8" horizon="#cce6f5" below="#9fc08a" sun={sun} />
      <Lights sun={sun} intensity={1.4} hemi={0.75} ground="#5d8a3a" />
      <Terrain width={1000} depth={900} z={-445} segX={220} segZ={220} height={height} color={color} />
      <Grass t={t} count={5200} area={area} heightAt={height} />
      <Trees spots={trees} />
      <Mountains z={-1000} seed={5} color="#8aa7b3" peak={150} />
    </>
  )
}

/** High on a grassy ledge above a valley filled with cloud, snow peaks ahead.
    The cloud carriers drift out over the valley toward the far range. */
const MOUNTAIN_EYE = 40

function MountainWorld({ t }: { t: Time }) {
  const sun = useMemo(() => sunDir(20, 128), [])
  const height = useMemo(() => (x: number, z: number) => {
    // The valley is open in front of the ledge and closes far away.
    const open = smooth(40, 430, Math.abs(x) + Math.max(0, -z - 1500) * 0.45)
    const far = smooth(-150, -1700, z)
    const r = ridged(x * 0.0021 + 7.3, z * 0.0021 + 3.1)
    return r * r * (150 + far * 620) * open + fbm(x * 0.01, z * 0.01) * 26 - 8
  }, [])
  const color = useMemo(() => {
    const forestC = new THREE.Color('#2f5c2c'), meadow = new THREE.Color('#6f9e46')
    const rock = new THREE.Color('#7d7a76'), snow = new THREE.Color('#f7f9fc')
    return (h: number, x: number, z: number) => {
      const slope = (Math.abs(height(x + 3, z) - height(x - 3, z)) + Math.abs(height(x, z + 3) - height(x, z - 3))) / 6
      const steep = smooth(0.7, 1.5, slope)
      const snowLine = 195 + (fbm(x * 0.02, z * 0.02) - 0.5) * 90
      const c = forestC.clone().lerp(meadow, fbm(x * 0.03, z * 0.03))
      c.lerp(rock, Math.max(smooth(80, 190, h), steep * 0.9))
      return c.lerp(snow, smooth(snowLine - 25, snowLine + 25, h) * (1 - steep * 0.3))
    }
  }, [height])
  // The ledge you stand on: grass and rock, breaking off into the valley.
  const ledge = useMemo(() => (x: number, z: number) => {
    const edge = smooth(-34, -60, z + (fbm(x * 0.05, 1.7) - 0.5) * 18)
    return MOUNTAIN_EYE - 4.6 + fbm(x * 0.08 + 2, z * 0.08) * 2.4 - edge * 70
  }, [])
  const ledgeColor = useMemo(() => {
    const g1 = new THREE.Color('#6fa443'), g2 = new THREE.Color('#9cc45a'), stone = new THREE.Color('#857f74')
    return (h: number, x: number, z: number) =>
      g1.clone().lerp(g2, fbm(x * 0.2, z * 0.2)).lerp(stone, smooth(0.62, 0.75, fbm(x * 0.35 + 5, z * 0.35)))
  }, [])
  const ledgeTrees = useMemo(() => {
    const rand = rng(61), out: TreeSpot[] = []
    for (let i = 0; i < 40; i++) {
      const z = -10 - rand() * 34
      const x = (rand() < 0.5 ? -1 : 1) * (16 + rand() * 40)
      out.push({ x, y: ledge(x, z), z, s: 1.4 + rand() * 1.1, kind: 0 })
    }
    return out
  }, [ledge])
  const valleyTrees = useMemo(() => {
    const rand = rng(67), out: TreeSpot[] = []
    for (let i = 0; i < 260; i++) {
      const z = -120 - rand() * 900
      const x = (rand() - 0.5) * (300 + -z * 0.9)
      const y = height(x, z)
      if (y > 150) continue
      out.push({ x, y, z, s: 4 + rand() * 4, kind: 0 })
    }
    return out
  }, [height])
  const puffs = useMemo(() => {
    const rand = rng(71), out: Puff[] = []
    const n = 160
    for (let i = 0; i < n; i++) {
      const z = -90 - rand() * 1700
      const far = Math.min(1, -z / 1800)
      out.push({
        x: (rand() - 0.5) * (240 + far * 1500),
        y: 6 + rand() * 18 + far * 20,
        z,
        s: 70 + rand() * 90 + far * 220,
        tex: Math.floor(rand() * 4),
        tint: 0.86 + rand() * 0.14,
      })
    }
    return out
  }, [])
  const grassArea = useMemo(() => ({ x: 34, zNear: -3, zFar: -34 }), [])
  const flowerArea = useMemo(() => ({ x: 34, zNear: -3, zFar: -34 }), [])
  return (
    <>
      <fog attach="fog" args={['#cfe3f3', 260, 3400]} />
      <GradientSky top="#2a78d8" horizon="#cfe3f3" below="#e3edf3" sun={sun} />
      <Lights sun={sun} sunColor="#fff2d8" intensity={1.8} hemi={0.95} sky="#dcedff" ground="#6b8a48" />
      <Terrain width={3400} depth={3000} z={-1560} segX={280} segZ={260} height={height} color={color} />
      <Terrain width={220} depth={80} z={-28} segX={150} segZ={60} height={ledge} color={ledgeColor} />
      <Grass t={t} count={7000} area={grassArea} heightAt={ledge} flowers={false} />
      <Wildflowers t={t} count={2400} area={flowerArea} heightAt={ledge} mix={[0.6, 0.25, 0.15]} seed={23} />
      <Trees spots={ledgeTrees} />
      <Trees spots={valleyTrees} />
      <CloudField t={t} puffs={puffs} drift={3} range={[-80, -1800]} />
      <Mountains z={-2900} seed={8} color="#a5b8c8" peak={560} />
    </>
  )
}

/** A still mountain lake at sunset: pine shores on both sides, snow peaks at
    the far end, all of it mirrored in the water. Boats sail out across it. */
function LakeWorld({ t }: { t: Time }) {
  const sun = useMemo(() => sunDir(5, 192), [])
  const lake = useMemo(() => (x: number, z: number) => Math.hypot(x / 170, (z + 470) / 700), [])
  const height = useMemo(() => (x: number, z: number) => {
    const shore = smooth(1, 1.14, lake(x, z))
    const hills = fbm(x * 0.011 + 2, z * 0.011) * 70 + 6
    const r = ridged(x * 0.0026 + 1.7, z * 0.0026 + 9.2)
    const peaks = smooth(-900, -1500, z) * r * r * 720
    return -3 + shore * (hills + peaks)
  }, [lake])
  const color = useMemo(() => {
    const beach = new THREE.Color('#6d6150'), pine = new THREE.Color('#203a26'), meadow = new THREE.Color('#3f5f2f')
    const rock = new THREE.Color('#5f5a55'), snow = new THREE.Color('#f5f1ec')
    return (h: number, x: number, z: number) => {
      const c = beach.clone().lerp(pine.clone().lerp(meadow, fbm(x * 0.02, z * 0.02) * 0.7), smooth(0.5, 6, h))
      c.lerp(rock, smooth(120, 260, h))
      return c.lerp(snow, smooth(300, 360, h + (fbm(x * 0.02, z * 0.02) - 0.5) * 80))
    }
  }, [])
  const trees = useMemo(() => {
    const rand = rng(81), out: TreeSpot[] = []
    const n = 520
    for (let i = 0; i < n; i++) {
      const z = -30 - Math.pow(rand(), 0.85) * 1000
      const side = rand() < 0.5 ? -1 : 1
      // the shore's x at this depth, then a little inland
      const k = Math.max(0, 1 - ((z + 470) / 700) ** 2)
      const x = side * (170 * Math.sqrt(k) + 14 + rand() * 120)
      const y = height(x, z)
      if (y < 0.8 || y > 110) continue
      out.push({ x, y, z, s: 2.6 + rand() * 2.4, kind: 0 })
    }
    return out
  }, [height])
  return (
    <>
      <fog attach="fog" args={['#e9c9a8', 300, 3200]} />
      <Sky distance={4500} sunPosition={sun} turbidity={9} rayleigh={2.6} mieCoefficient={0.006} mieDirectionalG={0.93} />
      <Lights sun={sun} sunColor="#ffc890" intensity={2} sky="#ffd9b4" ground="#253b3f" />
      <WaterSurface t={t} sun={sun} color="#1b3a47" width={3400} length={3400} speed={0.25} distortion={0.55} normalScale={3.5} />
      <Terrain width={2600} depth={2600} z={-1250} segX={260} segZ={260} height={height} color={color} />
      <Trees spots={trees} />
      <Mountains z={-2800} seed={4} color="#9c8f98" peak={420} />
    </>
  )
}

/** Tone mapping per place. The two drawn with drei's physical Sky (HDR
    values) need ACES; the gradient-sky places are lit for plain output. */
const TONE: Record<WorldId, number | null> = {
  river: null, forest: null, lake: 0.55, ocean: null, mountains: null, sky: null, meadow: null,
}

function ToneMapping({ exposure }: { exposure: number | null }) {
  const { gl, scene, invalidate } = useThree()
  useLayoutEffect(() => {
    gl.toneMapping = exposure === null ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping
    gl.toneMappingExposure = exposure ?? 1
    // Materials compiled under the previous setting need rebuilding.
    scene.traverse((o) => {
      const m = (o as THREE.Mesh).material
      for (const mat of Array.isArray(m) ? m : m ? [m] : []) mat.needsUpdate = true
    })
    invalidate()
  }, [gl, scene, exposure, invalidate])
  return null
}

const CAMERA_HEIGHT: Record<WorldId, number> = {
  river: 2.4, ocean: 3, sky: 0, meadow: 1.5, mountains: MOUNTAIN_EYE, lake: 2.6, forest: 2.1,
}

// ── canvas + failure handling ──────────────────────────────────────────────

class WorldBoundary extends Component<{ children: ReactNode; onFail: () => void }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(error: unknown) {
    console.warn('[Calm Mind] 3D world failed, using the flat scene', error)
    this.props.onFail()
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

export default function CalmWorld3D({ world, paused, onFail, onReady }: {
  world: WorldId; paused: boolean; onFail: () => void; onReady: () => void
}) {
  const t = useRef(0)
  return (
    <WorldBoundary onFail={onFail}>
      <Canvas
        style={{ position: 'absolute', inset: 0 }}
        // Same detail on every screen, so the therapist and the client see the same place.
        dpr={[1, 2]}
        frameloop={paused ? 'demand' : 'always'}
        camera={{ fov: FOV, near: 0.1, far: 12000, position: [0, CAMERA_HEIGHT[world], 0] }}
        gl={{ antialias: true, powerPreference: 'low-power' }}
        onCreated={({ gl }) => {
          // The browser can take the GPU context away (memory pressure, other
          // GPU work in the tab). CalmMind then rebuilds the canvas.
          gl.domElement.addEventListener('webglcontextlost', (e) => {
            e.preventDefault()
            console.warn('[Calm Mind] 3D context lost, rebuilding')
            onFail()
          })
        }}
      >
        <Clock t={t} paused={paused} />
        <CameraRig height={CAMERA_HEIGHT[world]} t={t} />
        <Ready onReady={onReady} />
        <ToneMapping exposure={TONE[world]} />
        {world === 'river' && <StreamWorld t={t} />}
        {world === 'forest' && <StreamWorld t={t} forest />}
        {world === 'mountains' && <MountainWorld t={t} />}
        {world === 'lake' && <LakeWorld t={t} />}
        {world === 'ocean' && <OceanWorld t={t} />}
        {world === 'sky' && <SkyWorld t={t} />}
        {world === 'meadow' && <MeadowWorld t={t} />}
      </Canvas>
    </WorldBoundary>
  )
}
