"use client"

import { useEffect, useRef, useState } from "react"
import { compute, draw, effect, frameLoop, init, storage, surface } from "vgpu"
import { getMarkMask, MARK_HEIGHT, MARK_WIDTH, SURGE_PERIOD } from "./hero-mark"
import hyperBackdropShader from "./hyper-backdrop.wgsl"
import hyperRenderShader from "./hyper-render.wgsl"
import hyperSimShader from "./hyper-sim.wgsl"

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
/** Must match FOCAL in hyper-render.wgsl. */
const FOCAL = 1.68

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
  /** World size of one mask pixel. */
  readonly pixel: number
  /** Width / height of the ink bounding box. */
  readonly aspect: number
}

function sampleWordmark(): Wordmark | null {
  const inside = getMarkMask()
  if (!inside) return null
  let ink = 0
  const edgePx: number[] = []
  for (let y = 0; y < MARK_HEIGHT; y++) {
    for (let x = 0; x < MARK_WIDTH; x++) {
      if (!inside(x, y)) continue
      ink++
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
  for (let y = 0; y < MARK_HEIGHT; y += spacing * 0.866, row++) {
    for (let x = (row % 2) * spacing * 0.5; x < MARK_WIDTH; x += spacing) {
      if (!inside(Math.round(x), Math.round(y))) continue
      fillPx.push(x + (rand() - 0.5) * spacing * 0.08, y + (rand() - 0.5) * spacing * 0.08)
    }
  }

  const scale = WORLD_W / MARK_WIDTH
  const cx = (MARK_WIDTH - 1) / 2
  const cy = (MARK_HEIGHT - 1) / 2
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
    pixel: scale,
    aspect: MARK_WIDTH / MARK_HEIGHT,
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
      home[o + 6] = spare && !isEdge ? 0.12 : 1
      home[o + 7] = spare ? rand() * 0.5 : 0.2 + rand() * 0.8

      // Assembled and lit from the first frame.
      particles[o] = x
      particles[o + 1] = y
      particles[o + 2] = z
      particles[o + 3] = (0.62 + 0.38 * edgeWeight) * (home[o + 6] ?? 1)
      particles[o + 7] = isEdge ? seed * 0.49 : 0.5 + seed * 0.49
      continue
    }

    if (i < LETTER_COUNT + TRAIL_COUNT) {
      // Short sparks fly off the contours; a few stretch into long rays.
      const k = pick(mark.edge)
      home[o] = mark.edge[k] ?? 0
      home[o + 1] = mark.edge[k + 1] ?? 0
      home[o + 2] = front + (rand() - 0.5) * 0.1
      home[o + 3] = seed
      home[o + 4] = 1
      home[o + 5] = 0.35 + rand() * 0.95
      home[o + 6] = 0.06 + rand() ** 4 * 1.15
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
  const slot = canvas.parentElement?.querySelector("[data-hero-mark]")?.getBoundingClientRect()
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
  readonly ready: boolean
  readonly onReadyChange: (ready: boolean) => void
}

export function HyperHeroGpu({ ready, onReadyChange }: HyperHeroGpuProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [animate, setAnimate] = useState(false)

  useEffect(() => {
    if (!("gpu" in navigator)) return
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)")
    const sync = () => {
      if (reduced.matches) onReadyChange(false)
      setAnimate(!reduced.matches)
    }
    sync()
    reduced.addEventListener("change", sync)
    return () => reduced.removeEventListener("change", sync)
  }, [onReadyChange])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !animate) return

    let disposed = false
    let disposeGpu: (() => void) | null = null
    const start = performance.now()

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

    window.addEventListener("pointermove", onPointerMove, { passive: true })
    document.documentElement.addEventListener("pointerleave", onPointerLeave, { passive: true })

    async function mount(target: HTMLCanvasElement) {
      const mark = sampleWordmark()
      if (!mark) return

      try {
        const gpu = await init({ powerPreference: "high-performance" })
        if (disposed) {
          gpu.dispose()
          return
        }

        const canvasSurface = surface(gpu, target, {
          clearColor: [0, 0, 0, 1],
          dpr: Math.min(window.devicePixelRatio || 1, 2),
        })

        const initial = createParticleBuffers(mark)
        const homeBuffer = storage(gpu, initial.home.byteLength, "read")
        homeBuffer.write(initial.home)
        const particleBuffer = storage(gpu, initial.particles.byteLength, "read-write")
        particleBuffer.write(initial.particles)

        const simPass = compute(gpu, hyperSimShader)
        const backdropEffect = effect(gpu, hyperBackdropShader)
        const particleDrawDark = draw(gpu, {
          shader: hyperRenderShader,
          vertices: 6,
          instances: PARTICLE_COUNT,
          blend: "additive",
        })
        const particleDrawLight = draw(gpu, {
          shader: hyperRenderShader,
          vertices: 6,
          instances: PARTICLE_COUNT,
          blend: {
            color: { src: "one", dst: "one", op: "reverse-subtract" },
            alpha: { src: "zero", dst: "one", op: "add" },
          },
        })

        let isLight = document.documentElement.dataset.theme === "light"
        const themeObserver = new MutationObserver(() => {
          isLight = document.documentElement.dataset.theme === "light"
        })
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme"],
        })

        let stage = measureStage(target, mark.aspect)
        let visible = true
        let frameIndex = 0
        let simTime = 0
        let lastTime = performance.now()
        let camYaw = 0
        let camPitch = 0

        const loop = frameLoop(gpu, (f) => {
          if (!visible) return
          const now = performance.now()
          const dt = Math.max(Math.min((now - lastTime) / 1000, 0.033), 0.001)
          lastTime = now
          simTime += dt

          if (frameIndex === 2) onReadyChange(true)
          frameIndex++

          const aspect = stage.width / stage.height
          // Keep the front face aligned with the CSS slot and lightning contacts.
          const camDist = (stage.height * FOCAL * WORLD_W) / (2 * stage.markWidth) + DEPTH / 2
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
            0.035 * Math.sin(simTime * 0.31) + (pointer.x - 0.5) * 0.12 * pointer.active
          const targetPitch =
            0.02 * Math.sin(simTime * 0.23) + (pointer.y - 0.5) * 0.08 * pointer.active
          camYaw += (targetYaw - camYaw) * (1 - Math.exp(-dt * 4.5))
          camPitch += (targetPitch - camPitch) * (1 - Math.exp(-dt * 4.5))

          // Let the logo settle before the first charge reaches the H.
          const surgeAge = ((now - start) / 1000 + SURGE_PERIOD - 0.97) % SURGE_PERIOD
          const flash = Math.exp(-surgeAge * 4)

          const lightMode = isLight ? 1 : 0
          const activeParticleDraw = isLight ? particleDrawLight : particleDrawDark

          backdropEffect.set({
            u: {
              time: simTime,
              aspect,
              pointerX: pointer.x,
              pointerY: pointer.y,
              pointerActive: pointer.active,
              centerY: stage.centerY / stage.height,
              flash,
              lightMode,
            },
          })

          activeParticleDraw.set({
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
              lightMode,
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
              state: [pointer.active, EDGE_COUNT, ARC_START, surgeAge],
            },
            home: homeBuffer,
            particles: particleBuffer,
          })

          f.computePass((cp) => {
            cp.dispatch(simPass, DISPATCH_GROUPS)
          })
          f.pass(canvasSurface, (p) => {
            p.draw(backdropEffect)
            p.draw(activeParticleDraw)
          })
        })

        const resize = new ResizeObserver(() => {
          stage = measureStage(target, mark.aspect)
        })
        resize.observe(target)
        const slot = target.parentElement?.querySelector("[data-hero-mark]")
        if (slot) resize.observe(slot)
        const observer = new IntersectionObserver(([entry]) => {
          visible = Boolean(entry?.isIntersecting)
        })
        observer.observe(target)

        disposeGpu = () => {
          themeObserver.disconnect()
          observer.disconnect()
          resize.disconnect()
          loop.stop()
          gpu.dispose()
        }
      } catch {
        // WebGPU failed to start: the static wordmark stays visible.
      }
    }

    void mount(canvas)

    return () => {
      disposed = true
      window.removeEventListener("pointermove", onPointerMove)
      document.documentElement.removeEventListener("pointerleave", onPointerLeave)
      disposeGpu?.()
    }
  }, [animate, onReadyChange])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      tabIndex={-1}
      data-hero-gpu=""
      className={`pointer-events-none absolute inset-0 h-full w-full motion-safe:transition-opacity motion-safe:duration-300 ${ready ? "opacity-100" : "opacity-0"}`}
    />
  )
}
