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
import { Component, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import * as THREE from 'three'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { PerformanceMonitor, Sky } from '@react-three/drei'
import { Water } from 'three/examples/jsm/objects/Water.js'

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
  const done = useRef(0)
  useFrame(() => {
    if (done.current > 1) return
    done.current += 1
    if (done.current === 2) onReady()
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
function GradientSky({ top, horizon, below, sun, sunColor = '#fff2d6' }: {
  top: string; horizon: string; below: string; sun: THREE.Vector3; sunColor?: string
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
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform vec3 uTop; uniform vec3 uHorizon; uniform vec3 uBelow; uniform vec3 uSun; uniform vec3 uSunColor;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        float h = d.y;
        vec3 c = h > 0.0
          ? mix(uHorizon, uTop, pow(clamp(h * 1.6, 0.0, 1.0), 0.6))
          : mix(uHorizon, uBelow, smoothstep(0.0, 0.15, -h));
        float s = max(dot(d, uSun), 0.0);
        c += uSunColor * (pow(s, 900.0) * 2.0 + pow(s, 40.0) * 0.18 + pow(s, 6.0) * 0.08);
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  }), [top, horizon, below, sun, sunColor])
  useEffect(() => () => material.dispose(), [material])
  return (
    <mesh material={material} frustumCulled={false} renderOrder={-1}>
      <sphereGeometry args={[5000, 32, 16]} />
    </mesh>
  )
}

function WaterSurface({ t, sun, color, width, length, z = 0, speed = 0.5, distortion = 2.4, normalScale = 1 }: {
  t: Time; sun: THREE.Vector3; color: string; width: number; length: number; z?: number
  speed?: number; distortion?: number; normalScale?: number
}) {
  const water = useMemo(() => {
    const w = new Water(new THREE.PlaneGeometry(width, length), {
      textureWidth: 512,
      textureHeight: 512,
      waterNormals: makeWaterNormals(),
      sunDirection: sun.clone().normalize(),
      sunColor: 0xfff4e0,
      waterColor: new THREE.Color(color).getHex(),
      distortionScale: distortion,
      fog: true,
    })
    w.rotation.x = -Math.PI / 2
    w.position.set(0, 0, z - length / 2 + 20)
    const u = (w.material as THREE.ShaderMaterial).uniforms
    u.size.value = normalScale
    return w
  }, [sun, color, width, length, z, distortion, normalScale])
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

interface TreeSpot { x: number; y: number; z: number; s: number; kind: 0 | 1 }

/** Instanced trees: pines (cones) and broadleaf (round crowns), varied greens. */
function Trees({ spots }: { spots: TreeSpot[] }) {
  const trunk = useRef<THREE.InstancedMesh>(null)
  const pine = useRef<THREE.InstancedMesh>(null)
  const round = useRef<THREE.InstancedMesh>(null)
  const pines = spots.filter((s) => s.kind === 0)
  const rounds = spots.filter((s) => s.kind === 1)
  useEffect(() => {
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), c = new THREE.Color()
    const rand = rng(11)
    spots.forEach((s, i) => {
      m.compose(new THREE.Vector3(s.x, s.y + 0.9 * s.s, s.z), q, new THREE.Vector3(s.s, s.s, s.s))
      trunk.current?.setMatrixAt(i, m)
    })
    pines.forEach((s, i) => {
      m.compose(new THREE.Vector3(s.x, s.y + 3.4 * s.s, s.z), q, new THREE.Vector3(s.s, s.s * (0.9 + rand() * 0.4), s.s))
      pine.current?.setMatrixAt(i, m)
      pine.current?.setColorAt(i, c.setHSL(0.31 + rand() * 0.05, 0.42, 0.2 + rand() * 0.08))
    })
    rounds.forEach((s, i) => {
      m.compose(new THREE.Vector3(s.x, s.y + 3.1 * s.s, s.z), q, new THREE.Vector3(s.s * 1.25, s.s * (1 + rand() * 0.25), s.s * 1.25))
      round.current?.setMatrixAt(i, m)
      round.current?.setColorAt(i, c.setHSL(0.24 + rand() * 0.07, 0.45, 0.27 + rand() * 0.1))
    })
    for (const r of [trunk, pine, round]) {
      if (!r.current) continue
      r.current.instanceMatrix.needsUpdate = true
      if (r.current.instanceColor) r.current.instanceColor.needsUpdate = true
    }
  }, [spots, pines, rounds])
  return (
    <>
      <instancedMesh ref={trunk} args={[undefined, undefined, spots.length]}>
        <cylinderGeometry args={[0.12, 0.2, 1.8, 6]} />
        <meshStandardMaterial color="#5b4330" roughness={1} />
      </instancedMesh>
      {pines.length > 0 && (
        <instancedMesh ref={pine} args={[undefined, undefined, pines.length]}>
          <coneGeometry args={[1.3, 4.6, 8]} />
          <meshStandardMaterial roughness={0.9} />
        </instancedMesh>
      )}
      {rounds.length > 0 && (
        <instancedMesh ref={round} args={[undefined, undefined, rounds.length]}>
          <icosahedronGeometry args={[1.5, 1]} />
          <meshStandardMaterial roughness={0.9} flatShading />
        </instancedMesh>
      )}
    </>
  )
}

/** Wind-blown grass blades (instanced), with a few flowers among them. */
function Grass({ t, count, area, heightAt }: {
  t: Time; count: number; area: { x: number; zNear: number; zFar: number }
  heightAt: (x: number, z: number) => number
}) {
  const ref = useRef<THREE.InstancedMesh>(null)
  const flowers = useRef<THREE.InstancedMesh>(null)
  const flowerCount = Math.round(count / 18)
  const uTime = useMemo(() => ({ value: 0 }), [])
  const blade = useMemo(() => {
    // A tapered blade, 4 segments high, with a dark-to-light colour gradient.
    const g = new THREE.BufferGeometry()
    const rows = 4, pos: number[] = [], col: number[] = [], idx: number[] = []
    const base = new THREE.Color('#2f5a1e'), tip = new THREE.Color('#a9cf62')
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
    for (let i = 0; i < count; i++) {
      // More blades close to the camera, where they are big on screen.
      const z = area.zNear - Math.pow(rand(), 1.6) * (area.zNear - area.zFar)
      const spread = area.x * (0.35 + 0.65 * ((area.zNear - z) / (area.zNear - area.zFar)))
      const x = (rand() - 0.5) * 2 * spread
      const h = 0.45 + rand() * 0.55
      q.setFromEuler(e.set(0, rand() * Math.PI, (rand() - 0.5) * 0.25))
      m.compose(new THREE.Vector3(x, heightAt(x, z) - 0.02, z), q, new THREE.Vector3(1, h, 1))
      ref.current?.setMatrixAt(i, m)
      ref.current?.setColorAt(i, c.setHSL(0.24 + rand() * 0.06, 0.5, 0.55 + rand() * 0.25))
    }
    const petals = ['#f27c9b', '#ffd34e', '#ffffff', '#b18cf2', '#ff9f5a']
    for (let i = 0; i < flowerCount; i++) {
      const z = area.zNear - rand() * (area.zNear - area.zFar) * 0.6
      const x = (rand() - 0.5) * 2 * area.x * 0.7
      m.compose(new THREE.Vector3(x, heightAt(x, z) + 0.42 + rand() * 0.2, z), q.identity(), new THREE.Vector3(1, 1, 1))
      flowers.current?.setMatrixAt(i, m)
      flowers.current?.setColorAt(i, c.set(petals[i % petals.length]))
    }
    for (const r of [ref, flowers]) {
      if (!r.current) continue
      r.current.instanceMatrix.needsUpdate = true
      if (r.current.instanceColor) r.current.instanceColor.needsUpdate = true
    }
  }, [count, flowerCount, area, heightAt])

  useFrame(() => { uTime.value = t.current })
  return (
    <>
      <instancedMesh ref={ref} args={[blade, material, count]} frustumCulled={false} />
      <instancedMesh ref={flowers} args={[undefined, undefined, flowerCount]}>
        <icosahedronGeometry args={[0.07, 1]} />
        <meshStandardMaterial roughness={0.6} />
      </instancedMesh>
    </>
  )
}

interface Puff { x: number; y: number; z: number; s: number; tex: number; tint: number }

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
          <spriteMaterial map={textures[p.tex]} transparent depthWrite={false} color={new THREE.Color().setScalar(p.tint)} fog />
        </sprite>
      ))}
    </group>
  )
}

// ── the four places ────────────────────────────────────────────────────────

/** A river (open valley, far mountains) or a forest stream (tall pines close
    on both banks, misty). The leaf carriers float on it toward the horizon. */
function StreamWorld({ t, quality, forest = false }: { t: Time; quality: number; forest?: boolean }) {
  const sun = useMemo(() => (forest ? sunDir(30, 160) : sunDir(24, 205)), [forest])
  const half = forest ? 2.9 : 4.2
  const height = useMemo(() => {
    const meander = (z: number) => Math.sin(z * 0.012) * 2.5 * smooth(-30, -160, z)
    return (x: number, z: number) => {
      const d = Math.abs(x - meander(z))
      const bank = smooth(half, half * 2, d) * (1.1 + fbm(x * 0.08, z * 0.08) * 1.6)
      const hills = smooth(20, 90, d) * fbm(x * 0.015 + 4, z * 0.015) * (forest ? 14 : 26)
      return bank + hills - 0.55 + (d < half ? -0.4 : 0)
    }
  }, [half, forest])
  const color = useMemo(() => {
    const mud = new THREE.Color(forest ? '#5a4a34' : '#7d6c4c')
    const grass = new THREE.Color(forest ? '#3f6430' : '#5f8f3e')
    const dark = new THREE.Color(forest ? '#2c4424' : '#3f6a2c')
    return (h: number, x: number, z: number) => {
      if (h < 0.25) return mud.clone().lerp(grass, smooth(0, 0.25, h))
      return grass.clone().lerp(dark, fbm(x * 0.05, z * 0.05) * 0.9)
    }
  }, [forest])
  const trees = useMemo(() => {
    const meander = (z: number) => Math.sin(z * 0.012) * 2.5 * smooth(-30, -160, z)
    const rand = rng(forest ? 27 : 21), out: TreeSpot[] = []
    const n = forest ? (quality > 0 ? 560 : 360) : 200
    for (let i = 0; i < n; i++) {
      const z = (forest ? -6 : -10) - Math.pow(rand(), forest ? 1 : 0.8) * (forest ? 300 : 420)
      const side = rand() < 0.5 ? -1 : 1
      const d = forest ? half + 2.2 + rand() * (z > -40 ? 14 : 40) : 8 + rand() * (z > -60 ? 22 : 70)
      const x = meander(z) + side * d
      const s = forest ? 1.3 + rand() * 1.5 : 0.8 + rand() * 0.9
      out.push({ x, y: height(x, z), z, s, kind: rand() < (forest ? 0.82 : 0.55) ? 0 : 1 })
    }
    return out
  }, [height, forest, half, quality])
  return (
    <>
      {forest
        ? <fog attach="fog" args={['#a9c3b4', 18, 300]} />
        : <fog attach="fog" args={['#c4def0', 60, 900]} />}
      {forest
        ? <Sky distance={4500} sunPosition={sun} turbidity={6} rayleigh={1.4} mieCoefficient={0.004} mieDirectionalG={0.85} />
        : <GradientSky top="#3f86d6" horizon="#c4def0" below="#9fb7a0" sun={sun} />}
      {forest
        ? <Lights sun={sun} intensity={1.9} sky="#c4dcc9" ground="#3d5a2c" />
        : <Lights sun={sun} intensity={1.35} hemi={0.75} />}
      <WaterSurface t={t} sun={sun} color={forest ? '#20463d' : '#1f5a52'} width={80} length={1400}
        speed={forest ? 0.75 : 0.6} distortion={forest ? 1.2 : 1.6} normalScale={forest ? 2.8 : 2.2} />
      <Terrain width={900} depth={1100} z={-530} segX={quality > 0 ? 240 : 140} segZ={quality > 0 ? 300 : 180} height={height} color={color} />
      <Trees spots={trees} />
      {!forest && <Mountains z={-1150} seed={2} peak={190} />}
    </>
  )
}

function OceanWorld({ t }: { t: Time }) {
  const sun = useMemo(() => sunDir(26, 150), [])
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
      <fog attach="fog" args={['#bcdcf0', 900, 8000]} />
      <GradientSky top="#2f78cc" horizon="#bcdcf0" below="#1d5f86" sun={sun} />
      <Lights sun={sun} sunColor="#ffe2bd" intensity={1.3} hemi={0.7} sky="#dbeeff" ground="#2b4b5a" />
      <WaterSurface t={t} sun={sun} color="#0b4a6e" width={9000} length={9000} speed={0.8} distortion={3.6} normalScale={1} />
      <mesh geometry={island} position={[-520, -6, -1900]} scale={[260, 90, 160]}>
        <meshStandardMaterial color="#4d6b4a" roughness={1} flatShading />
      </mesh>
      <mesh geometry={island} position={[380, -4, -2600]} scale={[140, 40, 90]}>
        <meshStandardMaterial color="#5d7563" roughness={1} flatShading />
      </mesh>
    </>
  )
}

function SkyWorld({ t, quality }: { t: Time; quality: number }) {
  const sun = useMemo(() => sunDir(30, 200), [])
  const puffs = useMemo(() => {
    const rand = rng(31), out: Puff[] = []
    const n = quality > 0 ? 340 : 200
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
  }, [quality])
  return (
    <>
      <fog attach="fog" args={['#c9e2f5', 500, 3200]} />
      <GradientSky top="#2c74cf" horizon="#c9e2f5" below="#e9f2f8" sun={sun} />
      <Lights sun={sun} intensity={1.3} hemi={0.75} />
      <CloudField t={t} puffs={puffs} drift={6} range={[60, -2400]} />
    </>
  )
}

function MeadowWorld({ t, quality }: { t: Time; quality: number }) {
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
      <Terrain width={1000} depth={900} z={-445} segX={quality > 0 ? 220 : 130} segZ={quality > 0 ? 220 : 130} height={height} color={color} />
      <Grass t={t} count={quality > 0 ? 5200 : 2600} area={area} heightAt={height} />
      <Trees spots={trees} />
      <Mountains z={-1000} seed={5} color="#8aa7b3" peak={150} />
    </>
  )
}

/** High on a grassy ledge above a valley filled with cloud, snow peaks ahead.
    The cloud carriers drift out over the valley toward the far range. */
const MOUNTAIN_EYE = 40

function MountainWorld({ t, quality }: { t: Time; quality: number }) {
  const sun = useMemo(() => sunDir(20, 128), [])
  const height = useMemo(() => (x: number, z: number) => {
    // The valley is open in front of the ledge and closes far away.
    const open = smooth(40, 430, Math.abs(x) + Math.max(0, -z - 1500) * 0.45)
    const far = smooth(-150, -1700, z)
    const r = ridged(x * 0.0021 + 7.3, z * 0.0021 + 3.1)
    return r * r * (150 + far * 620) * open + fbm(x * 0.01, z * 0.01) * 26 - 8
  }, [])
  const color = useMemo(() => {
    const forestC = new THREE.Color('#2d4a2a'), meadow = new THREE.Color('#5b7a3c')
    const rock = new THREE.Color('#6c6862'), snow = new THREE.Color('#f3f6fa')
    return (h: number, x: number, z: number) => {
      const slope = (Math.abs(height(x + 3, z) - height(x - 3, z)) + Math.abs(height(x, z + 3) - height(x, z - 3))) / 6
      const steep = smooth(0.7, 1.5, slope)
      const snowLine = 250 + (fbm(x * 0.02, z * 0.02) - 0.5) * 90
      const c = forestC.clone().lerp(meadow, fbm(x * 0.03, z * 0.03))
      c.lerp(rock, Math.max(smooth(80, 190, h), steep * 0.9))
      return c.lerp(snow, smooth(snowLine - 25, snowLine + 25, h) * (1 - steep * 0.55))
    }
  }, [height])
  // The ledge you stand on: grass and rock, breaking off into the valley.
  const ledge = useMemo(() => (x: number, z: number) => {
    const edge = smooth(-34, -60, z + (fbm(x * 0.05, 1.7) - 0.5) * 18)
    return MOUNTAIN_EYE - 4.6 + fbm(x * 0.08 + 2, z * 0.08) * 2.4 - edge * 70
  }, [])
  const ledgeColor = useMemo(() => {
    const g1 = new THREE.Color('#5e7f3a'), g2 = new THREE.Color('#7f9a48'), stone = new THREE.Color('#77736b')
    return (h: number, x: number, z: number) =>
      g1.clone().lerp(g2, fbm(x * 0.2, z * 0.2)).lerp(stone, smooth(0.62, 0.75, fbm(x * 0.35 + 5, z * 0.35)))
  }, [])
  const ledgeTrees = useMemo(() => {
    const rand = rng(61), out: TreeSpot[] = []
    for (let i = 0; i < 26; i++) {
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
    const n = quality > 0 ? 160 : 100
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
  }, [quality])
  const grassArea = useMemo(() => ({ x: 10, zNear: -3, zFar: -30 }), [])
  return (
    <>
      <fog attach="fog" args={['#c3daea', 260, 3400]} />
      <GradientSky top="#2e72c4" horizon="#c3daea" below="#dfe8ee" sun={sun} />
      <Lights sun={sun} intensity={1.5} hemi={0.75} sky="#d2e6fb" ground="#55663f" />
      <Terrain width={3400} depth={3000} z={-1560} segX={quality > 0 ? 280 : 180} segZ={quality > 0 ? 260 : 170} height={height} color={color} />
      <Terrain width={220} depth={80} z={-28} segX={quality > 0 ? 150 : 90} segZ={quality > 0 ? 60 : 40} height={ledge} color={ledgeColor} />
      <Grass t={t} count={quality > 0 ? 2600 : 1400} area={grassArea} heightAt={ledge} />
      <Trees spots={ledgeTrees} />
      <Trees spots={valleyTrees} />
      <CloudField t={t} puffs={puffs} drift={3} range={[-80, -1800]} />
      <Mountains z={-2900} seed={8} color="#a5b8c8" peak={560} />
    </>
  )
}

/** A still mountain lake at sunset: pine shores on both sides, snow peaks at
    the far end, all of it mirrored in the water. Boats sail out across it. */
function LakeWorld({ t, quality }: { t: Time; quality: number }) {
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
    const n = quality > 0 ? 520 : 320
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
  }, [height, quality])
  return (
    <>
      <fog attach="fog" args={['#e9c9a8', 300, 3200]} />
      <Sky distance={4500} sunPosition={sun} turbidity={9} rayleigh={2.6} mieCoefficient={0.006} mieDirectionalG={0.93} />
      <Lights sun={sun} sunColor="#ffc890" intensity={2} sky="#ffd9b4" ground="#253b3f" />
      <WaterSurface t={t} sun={sun} color="#1b3a47" width={3400} length={3400} speed={0.25} distortion={0.55} normalScale={3.5} />
      <Terrain width={2600} depth={2600} z={-1250} segX={quality > 0 ? 260 : 170} segZ={quality > 0 ? 260 : 170} height={height} color={color} />
      <Trees spots={trees} />
      <Mountains z={-2800} seed={4} color="#9c8f98" peak={420} />
    </>
  )
}

/** Tone mapping per place. The two drawn with drei's physical Sky (HDR
    values) need ACES; the gradient-sky places are lit for plain output. */
const TONE: Record<WorldId, number | null> = {
  river: null, forest: 0.6, lake: 0.55, ocean: null, mountains: null, sky: null, meadow: null,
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
  const [dpr, setDpr] = useState(1.5)
  const [quality, setQuality] = useState(1)
  return (
    <WorldBoundary onFail={onFail}>
      <Canvas
        style={{ position: 'absolute', inset: 0 }}
        dpr={[1, dpr]}
        frameloop={paused ? 'demand' : 'always'}
        camera={{ fov: FOV, near: 0.1, far: 12000, position: [0, CAMERA_HEIGHT[world], 0] }}
        gl={{ antialias: true, powerPreference: 'low-power' }}
        onCreated={({ gl }) => {
          gl.domElement.addEventListener('webglcontextlost', (e) => {
            e.preventDefault()
            onFail()
          })
        }}
      >
        {/* Lowers detail when frames drop; if it keeps struggling, back to flat. */}
        <PerformanceMonitor
          flipflops={3}
          onFallback={onFail}
          onDecline={() => { setDpr(1); setQuality(0) }}
          onIncline={() => setDpr(1.5)}
        />
        <Clock t={t} paused={paused} />
        <CameraRig height={CAMERA_HEIGHT[world]} t={t} />
        <Ready onReady={onReady} />
        <ToneMapping exposure={TONE[world]} />
        {world === 'river' && <StreamWorld t={t} quality={quality} />}
        {world === 'forest' && <StreamWorld t={t} quality={quality} forest />}
        {world === 'mountains' && <MountainWorld t={t} quality={quality} />}
        {world === 'lake' && <LakeWorld t={t} quality={quality} />}
        {world === 'ocean' && <OceanWorld t={t} />}
        {world === 'sky' && <SkyWorld t={t} quality={quality} />}
        {world === 'meadow' && <MeadowWorld t={t} quality={quality} />}
      </Canvas>
    </WorldBoundary>
  )
}
