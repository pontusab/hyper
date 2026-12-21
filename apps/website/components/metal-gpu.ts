import { effect, frame, init, sampler, surface, texture } from "vgpu"
import metalButtonShader from "./metal-button.wgsl"

interface MetalUniforms {
  width: number
  height: number
  silver: number
  press: number
  lightX: number
  lightY: number
  proximity: number
  pulse: number
}

export type DrawMetal = (uniforms: MetalUniforms) => void

async function createStudio() {
  // Poly Haven's Studio Small 08 (CC0), prefiltered linear luminance.
  // One 16 KiB half-float probe serves every finish and button size.
  const response = await fetch("/studio-small-08.r16f")
  if (!response.ok) throw new Error("Studio map unavailable")
  const pixels = await response.arrayBuffer()
  const size = [128, 64] as const
  const bytesPerRow = size[0] * 2
  if (pixels.byteLength !== bytesPerRow * size[1]) throw new Error("Invalid studio map")

  const gpu = await init()
  try {
    const studio = texture(gpu, {
      kind: "2d",
      size,
      format: "r16float",
      usage: ["texture_binding", "copy_dst"],
    })
    gpu.gpu.queue.writeTexture({ texture: studio.gpu }, pixels, { bytesPerRow }, size)
    const studioSampler = sampler(gpu, {
      addressModeU: "repeat",
      minFilter: "linear",
      magFilter: "linear",
    })
    return { gpu, studio, studioSampler }
  } catch (error) {
    gpu.dispose()
    throw error
  }
}

let shared: ReturnType<typeof createStudio> | undefined
let users = 0

// Only submit frames when a light, a press, or the canvas size changes.
export function registerMetalSurface(
  canvas: HTMLCanvasElement,
  onReady: (draw: DrawMetal) => void,
) {
  if (!navigator.gpu) return () => {}
  const studioPromise = (shared ??= createStudio())
  users++
  let disposed = false
  let release: (() => void) | undefined

  const fallback = () => {
    release?.()
    release = undefined
    delete canvas.dataset.ready
  }

  void studioPromise
    .then(async ({ gpu, studio, studioSampler }) => {
      if (disposed) return
      const target = surface(gpu, canvas, { dpr: Math.min(window.devicePixelRatio, 2) })
      release = () => target.dispose()
      const material = effect(gpu, metalButtonShader)
      release = () => {
        material.dispose()
        target.dispose()
      }
      await material.compile(target)
      if (disposed) return
      void gpu.lost.then(() => {
        if (!disposed) fallback()
      })
      onReady((u) => {
        if (!release) return
        try {
          material.set({ u, studio, studioSampler })
          frame(gpu, (f) => f.pass(target, material))
          if (!canvas.dataset.ready) canvas.dataset.ready = "true"
        } catch {
          fallback()
        }
      })
    })
    .catch(() => {
      if (!disposed) fallback()
    })

  return () => {
    disposed = true
    fallback()
    if (--users === 0) {
      shared = undefined
      void studioPromise.then(({ gpu }) => gpu.dispose()).catch(() => {})
    }
  }
}
