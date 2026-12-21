'use client'

import { useEffect, useRef } from 'react'
import { compute, draw, effect, frameLoop, init, storage, surface } from 'vgpu'
import hyperBackdropShader from './hyper-backdrop.wgsl'
import hyperRenderShader from './hyper-render.wgsl'
import hyperSimShader from './hyper-sim.wgsl'

/** Raster the wordmark is sampled from. `HyperWordmark` in hero.tsx draws the same text as SVG. */
export const MARK_RASTER = {
  width: 1600,
  height: 440,
  fontSize: 300,
  letterSpacing: -8,
  skew: -0.2,
} as const

const EDGE_COUNT = 10_000
const FILL_COUNT = 30_000
const LETTER_COUNT = EDGE_COUNT + FILL_COUNT
const TRAIL_COUNT = 5_000
const TUNNEL_COUNT = 1_800
const DUST_COUNT = 1_500
/** Must match BOLT_PARTICLES in hyper-sim.wgsl. */
const BOLT_PARTICLES = 96
const ARC_COUNT = 48 * BOLT_PARTICLES
const ARC_START = LETTER_COUNT + TRAIL_COUNT + TUNNEL_COUNT + DUST_COUNT
const PARTICLE_COUNT = ARC_START + ARC_COUNT
const DISPATCH_GROUPS = Math.ceil(PARTICLE_COUNT / 64)

/** World-space width and slab depth of the wordmark. */
const WORLD_W = 3.4
const DEPTH = 0.14
/** Must match FOCAL in hyper-render.wgsl and SURGE_PERIOD in hyper-sim.wgsl. */
const FOCAL = 1.68
const SURGE_PERIOD = 3.6

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface Wordmark {
  /** World-space xy pairs on the letter contours, one per contour pixel. */
  readonly edge: Float32Array
  /** World-space xy pairs on a jittered hex lattice filling the letters. */
  readonly fill: Float32Array
  /** World-space xy pairs of the trailing (left) silhouette, one per row. */
  readonly tail: Float32Array
  /** World size of one mask pixel. */
  readonly pixel: number
  /** Width / height of the ink bounding box. */
  readonly aspect: number
}

/** Rasterizes the slanted HYPER in the site font and samples it into world-space points. */
async function rasterizeWordmark(): Promise<Wordmark | null> {
  const W: number = MARK_RASTER.width
  const H: number = MARK_RASTER.height
  const c = document.createElement('canvas')
  c.width = W
  c.height = H
  const ctx = c.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null

  const family = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif'
  const font = `900 ${MARK_RASTER.fontSize}px ${family}`
  try {
    await Promise.race([
      document.fonts.load(font, 'HYPER'),
      new Promise((resolve) => window.setTimeout(resolve, 1200)),
    ])
  } catch {
    // Fall through to whatever face is available.
  }

  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, W, H)
  ctx.fillStyle = '#fff'
  ctx.font = font
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${MARK_RASTER.letterSpacing}px`
  ctx.setTransform(1, 0, MARK_RASTER.skew, 1, W / 2, H / 2)
  ctx.fillText('HYPER', 0, 0)

  const data = ctx.getImageData(0, 0, W, H).data
  const inside = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < W && y < H && (data[(y * W + x) * 4] ?? 0) > 127

  let minX = W
  let maxX = -1
  let minY = H
  let maxY = -1
  let ink = 0
  const edgePx: number[] = []
  const tailPx: number[] = []
  for (let y = 0; y < H; y++) {
    let rowStarted = false
    for (let x = 0; x < W; x++) {
      if (!inside(x, y)) continue
      ink++
      if (!rowStarted) {
        tailPx.push(x + 2, y)
        rowStarted = true
      }
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      if (!inside(x - 1, y) || !inside(x + 1, y) || !inside(x, y - 1) || !inside(x, y + 1)) {
        edgePx.push(x, y)
      }
    }
  }
  if (ink === 0 || edgePx.length === 0) return null

  // Hex lattice sized so the fill uses about 90% of the fill particles; the rest are spares.
  const rand = mulberry32(0x46494c4c)
  const spacing = Math.sqrt(ink / (0.866 * FILL_COUNT * 0.9))
  const fillPx: number[] = []
  let row = 0
  for (let y = minY; y <= maxY; y += spacing * 0.866, row++) {
    for (let x = minX + (row % 2) * spacing * 0.5; x <= maxX; x += spacing) {
      if (!inside(Math.round(x), Math.round(y))) continue
      fillPx.push(x + (rand() - 0.5) * spacing * 0.2, y + (rand() - 0.5) * spacing * 0.2)
    }
  }

  const boxW = maxX - minX + 1
  const boxH = maxY - minY + 1
  const scale = WORLD_W / boxW
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const toWorld = (px: readonly number[]) => {
    const out = new Float32Array(px.length)
    for (let i = 0; i < px.length; i += 2) {
      out[i] = ((px[i] ?? 0) - cx) * scale
      out[i + 1] = -((px[i + 1] ?? 0) - cy) * scale
    }
    return out
  }

  return {
    edge: toWorld(edgePx),
    fill: toWorld(fillPx),
    tail: toWorld(tailPx),
    pixel: scale,
    aspect: boxW / boxH,
  }
}

interface ParticleBuffers {
  readonly home: Float32Array<ArrayBuffer>
  readonly particles: Float32Array<ArrayBuffer>
}

/**
 * Home = { a: vec4f, b: vec4f } and Particle = { pos: vec4f, vel: vec4f }: 8 floats each.
 * Order matters to the shader: contour particles first, arcs last.
 */
function createParticleBuffers(mark: Wordmark): ParticleBuffers {
  const rand = mulberry32(0x48595045)
  const home = new Float32Array(PARTICLE_COUNT * 8)
  const particles = new Float32Array(PARTICLE_COUNT * 8)
  const front = DEPTH / 2
  const pick = (src: Float32Array) => Math.floor(rand() * (src.length / 2)) * 2

  for (let i = 0; i < PARTICLE_COUNT; i++) {
    const o = i * 8
    const seed = rand()

    if (i < LETTER_COUNT) {
      const isEdge = i < EDGE_COUNT
      const src = isEdge ? mark.edge : mark.fill
      const slot = isEdge ? i : i - EDGE_COUNT
      // Every sampled point is used once (evenly thinned if there are too many);
      // leftover particles are spares that can shed.
      const points = src.length / 2
      const budget = isEdge ? EDGE_COUNT : FILL_COUNT
      const spare = points <= budget && slot >= points
      const k = spare
        ? pick(src)
        : (points > budget ? Math.floor((slot * points) / budget) : slot) * 2
      const jitter = spare ? mark.pixel : 0
      const x = (src[k] ?? 0) + (rand() - 0.5) * jitter
      const y = (src[k + 1] ?? 0) + (rand() - 0.5) * jitter

      // Spare contour particles fill the side walls of the slab, dimmer toward the back.
      const z = isEdge && spare ? (rand() - 0.5) * DEPTH : front
      const edgeWeight = isEdge ? (spare ? 0.35 + 0.45 * (z / DEPTH + 0.5) : 1) : 0

      home[o] = x
      home[o + 1] = y
      home[o + 2] = z
      home[o + 3] = seed
      home[o + 4] = 0
      home[o + 5] = edgeWeight
      home[o + 7] = spare ? rand() * 0.5 : 0.2 + rand() * 0.8

      // Assembled and lit from the first frame.
      particles[o] = x
      particles[o + 1] = y
      particles[o + 2] = z
      particles[o + 3] = 0.62 + 0.38 * edgeWeight
      particles[o + 7] = isEdge ? seed * 0.49 : 0.5 + seed * 0.49
      continue
    }

    if (i < LETTER_COUNT + TRAIL_COUNT) {
      const k = pick(mark.tail)
      home[o] = mark.tail[k] ?? 0
      home[o + 1] = mark.tail[k + 1] ?? 0
      home[o + 2] = front + (rand() - 0.5) * 0.1
      home[o + 3] = seed
      home[o + 4] = 1
      home[o + 5] = 0.5 + rand() * 1.2
      home[o + 6] = 0.35 + rand() * rand() * 2.4
      home[o + 7] = rand()
      particles[o + 7] = 1 + seed * 0.999
      continue
    }

    if (i < ARC_START) {
      const isTunnel = i < LETTER_COUNT + TRAIL_COUNT + TUNNEL_COUNT
      const strand = isTunnel ? 2 : 3
      home[o] = rand()
      home[o + 1] = isTunnel ? (rand() + rand() + rand() - 1.5) * 0.9 : (rand() - 0.5) * 3.4
      home[o + 2] = isTunnel ? -1.9 + rand() * 2.9 : -2.2 + rand() * 3.4
      home[o + 3] = seed
      home[o + 4] = strand
      home[o + 5] = isTunnel ? 1.5 + rand() * rand() * 6 : 0.08 + rand() * 0.22
      particles[o + 7] = strand + seed * 0.999
      continue
    }

    home[o + 3] = seed
    home[o + 4] = 4
    particles[o + 7] = 4 + seed * 0.999
  }

  return { home, particles }
}

interface StageLayout {
  /** CSS pixel size of the canvas. */
  width: number
  height: number
  /** CSS pixel width of the wordmark and y of its center. */
  markWidth: number
  centerY: number
}

/** Places the particle wordmark exactly over the `[data-hero-mark]` slot in the hero lockup. */
function measureStage(canvas: HTMLCanvasElement, markAspect: number): StageLayout {
  const rect = canvas.getBoundingClientRect()
  const width = Math.max(rect.width, 1)
  const height = Math.max(rect.height, 1)
  const slot = canvas.parentElement?.querySelector('[data-hero-mark]')?.getBoundingClientRect()
  if (!slot || slot.width <= 0) {
    return { width, height, markWidth: Math.min(width * 0.8, 860), centerY: height * 0.36 }
  }
  return {
    width,
    height,
    markWidth: Math.min(slot.width, slot.height * markAspect),
    centerY: slot.top + slot.height / 2 - rect.top,
  }
}

interface HyperHeroGpuProps {
  /** Called once the first WebGPU frame is on screen, so the static wordmark can fade out. */
  readonly onReady?: () => void
}

export function HyperHeroGpu({ onReady }: HyperHeroGpuProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const onReadyRef = useRef(onReady)
  onReadyRef.current = onReady

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    // Without WebGPU, or with reduced motion, the static wordmark in the hero stays as is.
    if (!('gpu' in navigator)) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return

    let disposed = false
    let disposeGpu: (() => void) | null = null

    const pointer = {
      x: 0.5,
      y: 0.4,
      targetX: 0.5,
      targetY: 0.4,
      worldX: 0,
      worldY: 0,
      worldVx: 0,
      worldVy: 0,
      active: 0,
      targetActive: 0,
    }

    const onPointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const nx = (e.clientX - rect.left) / rect.width
      const ny = (e.clientY - rect.top) / rect.height
      if (nx < 0 || nx > 1 || ny < 0 || ny > 1) {
        pointer.targetActive = 0
        return
      }
      pointer.targetX = nx
      pointer.targetY = ny
      pointer.targetActive = 1
    }

    const onPointerLeave = () => {
      pointer.targetActive = 0
    }

    window.addEventListener('pointermove', onPointerMove, { passive: true })
    document.documentElement.addEventListener('pointerleave', onPointerLeave, { passive: true })

    async function mount() {
      if (!canvas) return
      const mark = await rasterizeWordmark()
      if (disposed || !mark) return

      try {
        const gpu = await init({ powerPreference: 'high-performance' })
        if (disposed) {
          gpu.dispose()
          return
        }

        const canvasSurface = surface(gpu, canvas, {
          clearColor: [0, 0, 0, 1],
          dpr: Math.min(window.devicePixelRatio || 1, 2),
        })

        const initial = createParticleBuffers(mark)
        const homeBuffer = storage(gpu, initial.home.byteLength, 'read')
        homeBuffer.write(initial.home)
        const particleBuffer = storage(gpu, initial.particles.byteLength, 'read-write')
        particleBuffer.write(initial.particles)

        const simPass = compute(gpu, hyperSimShader)
        const backdropEffect = effect(gpu, hyperBackdropShader)
        const particleDraw = draw(gpu, {
          shader: hyperRenderShader,
          vertices: 6,
          instances: PARTICLE_COUNT,
          blend: 'additive',
        })

        let stage = measureStage(canvas, mark.aspect)
        let frameIndex = 0
        let simTime = 0
        let lastTime = performance.now()
        let camYaw = 0
        let camPitch = 0

        const loop = frameLoop(gpu, (f) => {
          const now = performance.now()
          const dt = Math.max(Math.min((now - lastTime) / 1000, 0.033), 0.001)
          lastTime = now
          simTime += dt

          // The lockup can move when fonts load or the viewport changes.
          if (frameIndex % 20 === 0) stage = measureStage(canvas, mark.aspect)
          if (frameIndex === 2) onReadyRef.current?.()
          frameIndex++

          const aspect = stage.width / stage.height
          const camDist = (stage.height * FOCAL * WORLD_W) / (2 * stage.markWidth)
          const yOffset = 1 - (2 * stage.centerY) / stage.height
          const sizeScale = Math.max(0.35, Math.min(1.6, stage.markWidth / 760))
          const markHalf = stage.markWidth / mark.aspect / stage.height

          pointer.x += (pointer.targetX - pointer.x) * (1 - Math.exp(-dt * 9))
          pointer.y += (pointer.targetY - pointer.y) * (1 - Math.exp(-dt * 9))
          pointer.active += (pointer.targetActive - pointer.active) * (1 - Math.exp(-dt * 5))

          // Unproject the pointer onto the wordmark plane.
          const nextWorldX = ((pointer.x * 2 - 1) * aspect * camDist) / FOCAL
          const nextWorldY = ((1 - pointer.y * 2 - yOffset) * camDist) / FOCAL
          const velScale = 0.35 / Math.max(dt, 0.004)
          pointer.worldVx = Math.max(-8, Math.min(8, (nextWorldX - pointer.worldX) * velScale))
          pointer.worldVy = Math.max(-8, Math.min(8, (nextWorldY - pointer.worldY) * velScale))
          pointer.worldX = nextWorldX
          pointer.worldY = nextWorldY

          // Slow sway plus pointer parallax so the slab reads as 3D.
          const targetYaw =
            0.09 * Math.sin(simTime * 0.31) + (pointer.x - 0.5) * 0.28 * pointer.active
          const targetPitch =
            0.04 * Math.sin(simTime * 0.23) + (pointer.y - 0.5) * 0.16 * pointer.active
          camYaw += (targetYaw - camYaw) * (1 - Math.exp(-dt * 4.5))
          camPitch += (targetPitch - camPitch) * (1 - Math.exp(-dt * 4.5))

          // Same surge clock as the compute shader, for the backdrop flare.
          const surgeCycle = (((simTime / SURGE_PERIOD - 0.04) % 1) + 1) % 1
          const flash = Math.exp(-surgeCycle * SURGE_PERIOD * 4)

          backdropEffect.set({
            u: {
              time: simTime,
              aspect,
              pointerX: pointer.x,
              pointerY: pointer.y,
              pointerActive: pointer.active,
              centerY: stage.centerY / stage.height,
              flash,
              _pad2: 0,
            },
          })

          particleDraw.set({
            u: {
              time: simTime,
              aspect,
              camYaw,
              camPitch,
              viewportW: stage.width,
              viewportH: stage.height,
              camDist,
              yOffset,
              sizeScale,
              markHalf,
              _pad1: 0,
              _pad2: 0,
            },
            particles: particleBuffer,
          })

          simPass.set({
            sim: {
              time: simTime,
              dt,
              aspect,
              count: PARTICLE_COUNT,
              pointer: [pointer.worldX, pointer.worldY, pointer.worldVx, pointer.worldVy],
              state: [pointer.active, EDGE_COUNT, ARC_START, 0],
            },
            home: homeBuffer,
            particles: particleBuffer,
          })

          f.computePass((cp) => {
            cp.dispatch(simPass, DISPATCH_GROUPS)
          })
          f.pass(canvasSurface, (p) => {
            p.draw(backdropEffect)
            p.draw(particleDraw)
          })
        })

        disposeGpu = () => {
          loop.stop()
          gpu.dispose()
        }
      } catch {
        // WebGPU failed to start: the static wordmark stays visible.
      }
    }

    void mount()

    return () => {
      disposed = true
      window.removeEventListener('pointermove', onPointerMove)
      document.documentElement.removeEventListener('pointerleave', onPointerLeave)
      disposeGpu?.()
    }
  }, [])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full"
    />
  )
}
