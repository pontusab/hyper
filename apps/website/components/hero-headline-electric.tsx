"use client"

import { useEffect, useRef } from "react"
import { getMarkMask, MARK_HEIGHT, MARK_WIDTH, SURGE_PERIOD } from "./hero-mark"

/**
 * Full-width electrical discharges above the GPU particles. The same paths also
 * work over the static SVG when WebGPU isn't available.
 */

const TAU = Math.PI * 2
const BOLTS = 3
const SAMPLES = 72

function hash(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453
  return x - Math.floor(x)
}

/** Piecewise-linear noise in [-1, 1]: sharp kinks, like the wordmark bolts. */
function jag(x: number, key: number): number {
  const cell = Math.floor(x)
  const f = x - cell
  const a = hash(cell * 12.9898 + key) * 2 - 1
  const b = hash((cell + 1) * 12.9898 + key) * 2 - 1
  return a + (b - a) * f
}

interface Point {
  readonly x: number
  readonly y: number
}

/** Layer a narrow filament over a soft blue corona, with thinner forks. */
function sideBolt(
  ctx: CanvasRenderingContext2D,
  mark: DOMRect,
  side: -1 | 1,
  primary: boolean,
  time: number,
  isLight: boolean,
) {
  const h = mark.height
  const reach = mark.left
  const scale = Math.min(1, Math.max(0.55, h / 155))
  const seed = (side === 1 ? 41 : 13) + (primary ? 0 : 109)
  const phase = time * 1.4 + seed
  const pulse = 0.5 + 0.5 * Math.sin(phase * 3.1)
  const power = (primary ? 0.82 : 0.46) + 0.12 * pulse + 0.06 * jag(time * 15, seed)
  const tint = isLight ? (primary ? "#2563eb" : "#60a5fa") : primary ? "#1f5fff" : "#97bbff"
  const extent = primary ? reach + h * 0.4 : Math.min(reach * 0.86, h * 1.65)
  const slope = (primary ? -1 : 1) * side
  const contact = side === -1 ? (primary ? 0.06 : 0.16) : primary ? 0.015 : 0.14
  const x = (side === -1 ? mark.left : mark.right) - side * h * contact
  const y = mark.top + h * (0.5 + slope * (primary ? 0.19 : 0.25))

  ctx.save()
  ctx.translate(x, y)
  ctx.scale(side, slope)
  ctx.globalCompositeOperation = isLight ? "source-over" : "lighter"
  ctx.lineCap = "round"
  ctx.lineJoin = "round"

  // Pin roughness to distance along the bolt, so wider screens reveal more
  // detail instead of stretching the same zigzag across the viewport.
  const path = new Path2D()
  const forks = new Path2D()
  const steps = Math.max(32, Math.ceil(extent / (2.3 * scale)))
  const amplitude = Math.min(h * 0.23, extent * 0.18)
  path.moveTo(0, 0)
  for (let i = 1; i <= steps; i++) {
    const dx = (i / steps) * extent
    const u = dx / h
    const drift = Math.min(u, 2) * h * 0.21
    const dy =
      drift +
      Math.min(1, u * 5) *
        amplitude *
        (jag(u * 2.6 + time * 0.55, seed) * 0.47 +
          jag(u * 7 + time * 1.2, seed + 1) * 0.29 +
          jag(u * 19 - time * 2.6, seed + 2) * 0.15 +
          jag(u * 42 + time * 4, seed + 3) * 0.09 +
          jag(u * 88 - time * 7, seed + 4) * 0.05)
    path.lineTo(dx, dy)
    if (i % 9 !== 3) continue
    const key = i + seed
    const length = h * (0.18 + 0.48 * hash(key))
    const bend = (hash(key + 1) - 0.5) * h * 0.55
    forks.moveTo(dx, dy)
    for (let j = 1; j <= 24; j++) {
      const v = j / 24
      const kink = jag(v * 5 + time, key) + 0.45 * jag(v * 16 - 3 * time, key + 2)
      forks.lineTo(dx + length * v, dy + bend * v + kink * Math.min(v, 0.25) * length * 0.38)
    }
  }

  const fade = ctx.createLinearGradient(0, 0, extent, 0)
  fade.addColorStop(0, tint)
  fade.addColorStop(0.63, tint)
  fade.addColorStop(1, primary ? tint : "transparent")
  ctx.strokeStyle = fade
  ctx.globalAlpha = power * (isLight ? 0.5 : 0.78)
  ctx.lineWidth = 0.85 * scale
  ctx.stroke(forks)
  // Reuse the path for each layer instead of blurring the full canvas.
  const coronaGain = isLight ? 0.65 : 1.95
  for (const width of [30, 16, 8, 4, 2]) {
    ctx.globalAlpha = power * (coronaGain / width)
    ctx.lineWidth = width * scale
    ctx.stroke(path)
  }
  ctx.globalAlpha = power * (isLight ? 0.92 : 1)
  ctx.lineWidth = 1.25 * scale
  if (primary) ctx.strokeStyle = isLight ? "#1d4ed8" : "#effaff"
  ctx.stroke(path)
  if (isLight && primary) {
    ctx.globalAlpha = power * 0.55
    ctx.lineWidth = 0.65 * scale
    ctx.strokeStyle = "#e0f2fe"
    ctx.stroke(path)
  }

  // A short charge arrives at the H and leaves through the R.
  const travel = ((time % SURGE_PERIOD) - (side === -1 ? 0.65 : 1.45)) / 0.42
  if (primary && travel > 0 && travel < 1) {
    const center = reach * (side === -1 ? 1 - travel : travel)
    const radius = Math.min(reach * 0.6, 70 * scale)
    const charge = ctx.createLinearGradient(center - radius, 0, center + radius, 0)
    charge.addColorStop(0, "transparent")
    charge.addColorStop(0.5, isLight ? "#1e40af" : "#90ceff")
    charge.addColorStop(1, "transparent")
    ctx.strokeStyle = charge
    ctx.globalAlpha = Math.sin(travel * Math.PI) * 0.75
    ctx.lineWidth = 3 * scale
    ctx.stroke(path)
    ctx.lineWidth = scale
    ctx.stroke(forks)
    ctx.globalAlpha = power
  }

  const flare = ctx.createRadialGradient(0, 0, 0, 0, 0, 62)
  if (isLight) {
    flare.addColorStop(0, "rgba(29, 78, 216, 0.55)")
    flare.addColorStop(0.16, "rgba(59, 130, 246, 0.28)")
    flare.addColorStop(0.45, primary ? "rgba(59, 130, 246, 0.08)" : "rgba(96, 165, 250, 0.05)")
    flare.addColorStop(1, "transparent")
  } else {
    flare.addColorStop(0, "#ffffff")
    flare.addColorStop(0.08, "#c8ecff")
    flare.addColorStop(0.24, primary ? "#357dffbb" : "#a3caff88")
    flare.addColorStop(1, "transparent")
  }
  ctx.fillStyle = flare
  ctx.scale(scale * (1 + pulse * 0.25), scale * 0.6)
  ctx.fillRect(-62, -62, 124, 124)
  ctx.scale(1.7, 0.1)
  ctx.fillRect(-62, -62, 124, 124)
  ctx.restore()
}

/** Bottom edge of the HYPER wordmark, mapped into the wordmark slot. */
function sampleWordmarkBottom(slot: DOMRect, origin: DOMRect): Point[] {
  const inside = getMarkMask()
  if (!inside) return []
  const points: Point[] = []
  for (let x = 0; x < MARK_WIDTH; x += 2) {
    for (let y = MARK_HEIGHT - 1; y >= 0; y--) {
      if (!inside(x, y)) continue
      const sx = slot.left - origin.left + (x / MARK_WIDTH) * slot.width
      const sy = slot.top - origin.top + (y / MARK_HEIGHT) * slot.height
      points.push({ x: sx, y: sy })
      break
    }
  }
  return points
}

/** Top edge of the headline glyphs, laid out exactly as the browser renders them. */
function sampleHeadlineTop(h1: HTMLElement, origin: DOMRect): Point[] {
  const style = getComputedStyle(h1)
  const fontSize = Number.parseFloat(style.fontSize)
  const lineHeight = Number.parseFloat(style.lineHeight) || fontSize * 1.05
  const letterSpacing = Number.parseFloat(style.letterSpacing) || 0

  const probe = document.createElement("canvas").getContext("2d")
  if (!probe) return []
  probe.font = `${style.fontWeight} ${fontSize}px ${style.fontFamily}`
  const metrics = probe.measureText("Hxg")
  const halfLeading =
    (lineHeight - (metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent)) / 2

  const range = document.createRange()
  const walker = document.createTreeWalker(h1, NodeFilter.SHOW_TEXT)
  const textNode = walker.nextNode()
  if (!textNode) return []
  const text = textNode.textContent ?? ""

  const lines: { top: number; left: number; right: number; text: string }[] = []
  for (let i = 0; i < text.length; i++) {
    range.setStart(textNode, i)
    range.setEnd(textNode, i + 1)
    const r = range.getBoundingClientRect()
    if (r.width === 0) continue
    const line = lines.find((l) => Math.abs(l.top - r.top) < 2)
    if (line) {
      line.left = Math.min(line.left, r.left)
      line.right = Math.max(line.right, r.right)
      line.text += text[i]
    } else {
      lines.push({ top: r.top, left: r.left, right: r.right, text: text[i] ?? "" })
    }
  }

  const points: Point[] = []
  // Strikes land on the first row only.
  const firstRow = lines
    .slice()
    .sort((a, b) => a.top - b.top)
    .slice(0, 1)
  for (const line of firstRow) {
    const baseline = line.top - origin.top + halfLeading + metrics.fontBoundingBoxAscent
    const width = Math.ceil(line.right - line.left + 8)
    const raster = document.createElement("canvas")
    raster.width = Math.max(1, width)
    raster.height = Math.ceil(lineHeight + 8)
    const ctx = raster.getContext("2d", { willReadFrequently: true })
    if (!ctx) continue
    ctx.font = probe.font
    ctx.fillStyle = "#fff"
    ctx.textAlign = "center"
    ctx.textBaseline = "alphabetic"
    if ("letterSpacing" in ctx) ctx.letterSpacing = `${letterSpacing}px`
    ctx.fillText(line.text, width / 2 + letterSpacing / 2, baseline - (line.top - origin.top) + 4)

    const data = ctx.getImageData(0, 0, raster.width, raster.height).data
    const inside = (x: number, y: number) =>
      x >= 0 &&
      y >= 0 &&
      x < raster.width &&
      y < raster.height &&
      (data[(y * raster.width + x) * 4 + 3] ?? 0) > 140
    const left = (line.left + line.right) / 2 - origin.left - width / 2
    for (let x = 1; x < raster.width - 1; x += 2) {
      for (let y = 1; y < raster.height - 1; y++) {
        if (!inside(x, y)) continue
        points.push({ x: left + x, y: line.top - origin.top + y - 4 })
        break
      }
    }
  }
  return points
}

export function HeroHeadlineElectric() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    const lockup = canvas?.parentElement
    const slot = lockup?.querySelector("[data-hero-mark]")
    const h1 = lockup?.querySelector("h1")
    if (!canvas || !lockup || !(slot instanceof HTMLElement) || !h1) return
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)")
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    let from: Point[] = []
    let to: Point[] = []
    let mark = new DOMRect()
    let width = 0
    let height = 0
    let raf = 0
    let disposed = false
    let visible = true

    const layout = () => {
      const rect = lockup.getBoundingClientRect()
      const box = slot.getBoundingClientRect()
      // Size the overlay only to the active strip, not the entire hero.
      const top = Math.max(0, box.top - rect.top - box.height * 1.35)
      const origin = new DOMRect(rect.left, rect.top + top)
      mark = new DOMRect(box.left - origin.left, box.top - origin.top, box.width, box.height)
      width = rect.width
      height = h1.getBoundingClientRect().bottom - origin.top
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.max(1, Math.round(width * dpr))
      canvas.height = Math.max(1, Math.round(height * dpr))
      canvas.style.top = `${top}px`
      canvas.style.width = `${width}px`
      canvas.style.height = `${height}px`
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      if (!reduced.matches) {
        from = sampleWordmarkBottom(box, origin)
        to = sampleHeadlineTop(h1, origin)
      }
    }

    const start = performance.now()
    let isLight = document.documentElement.dataset.theme === "light"
    let nextBlueAt = 4 + Math.random() * 4
    let blueKey = -1
    const draw = (now: number) => {
      if (disposed || !visible) return
      const t = reduced.matches ? 0 : (now - start) / 1000
      ctx.clearRect(0, 0, width, height)
      for (const side of [-1, 1] as const) {
        sideBolt(ctx, mark, side, false, t, isLight)
        sideBolt(ctx, mark, side, true, t, isLight)
      }
      if (reduced.matches) return

      if (from.length > 0 && to.length > 0) {
        for (let b = 0; b < BOLTS; b++) {
          const rate = 1.8 + hash(b * 3.1)
          const slotT = t * rate + hash(b * 7.7) * 10
          const slotFrac = slotT - Math.floor(slotT)
          const key = b * 101 + Math.floor(slotT) * 977

          // Pick a fresh strike and keep its color through the fade.
          if (t >= nextBlueAt && slotFrac < 0.15) {
            blueKey = key
            nextBlueAt = t + 4 + Math.random() * 4
          }
          const blue = key === blueKey
          if (!blue && (hash(key + 20) > 0.48 || slotFrac > 0.68)) continue

          const a = from[Math.floor(hash(key) * from.length)]
          if (!a) continue
          // Land on the headline point closest in x, so the strike falls roughly downward.
          let target = to[0]
          let best = Number.POSITIVE_INFINITY
          for (let c = 0; c < 12; c++) {
            const cand = to[Math.floor(hash(key + c * 9.1 + 2) * to.length)]
            if (!cand) continue
            const score = Math.abs(cand.x - a.x) + hash(key + c) * 40
            if (score < best) {
              best = score
              target = cand
            }
          }
          if (!target) continue

          // Stay lit through the strike, then fade, so the bolt is still visible when it lands.
          const life = blue ? 1 - slotFrac ** 3 : 0.76 * (1 - slotFrac / 0.68)
          const flicker = 0.55 + 0.45 * hash(key + slotFrac * 40)
          const alpha = life * flicker

          const dx = target.x - a.x
          const dy = target.y - a.y
          const len = Math.hypot(dx, dy) || 1
          const nx = -dy / len
          const ny = dx / len

          const trace = () => {
            ctx.beginPath()
            for (let s = 0; s <= SAMPLES; s++) {
              const u = s / SAMPLES
              const pin = Math.sin(u * Math.PI)
              let off = 0
              let amp = 1
              let freq = 5
              for (let o = 0; o < 5; o++) {
                off += jag(u * freq + t * 2.4 * (1 + o), key + o * 17) * amp
                amp *= 0.64
                freq *= 2.1
              }
              const px = a.x + dx * u + nx * off * pin * len * 0.07
              const py = a.y + dy * u + ny * off * pin * len * 0.07
              if (s === 0) ctx.moveTo(px, py)
              else ctx.lineTo(px, py)
            }
          }

          ctx.lineCap = "round"
          ctx.lineJoin = "round"
          trace()
          if (blue) {
            ctx.save()
            ctx.shadowColor = isLight ? "#2563eb" : "#1f5fff"
            ctx.shadowBlur = (isLight ? 5 : 8) * ctx.getTransform().a
          }
          ctx.strokeStyle = isLight
            ? blue
              ? `rgba(37, 99, 235, ${0.5 * alpha})`
              : `rgba(24, 23, 21, ${0.14 * alpha})`
            : blue
              ? `rgba(31, 95, 255, ${0.95 * alpha})`
              : `rgba(186, 214, 255, ${0.16 * alpha})`
          ctx.lineWidth = blue ? 3 : 2.2
          ctx.stroke()
          ctx.strokeStyle = isLight
            ? blue
              ? `rgba(29, 78, 216, ${0.92 * alpha})`
              : `rgba(24, 23, 21, ${0.42 * alpha})`
            : `rgba(255, 255, 255, ${0.9 * alpha})`
          ctx.lineWidth = blue ? 1 : 0.7
          ctx.stroke()

          // A brief spark where the bolt hits the first row.
          if (slotFrac < 0.35) {
            const spark = (1 - slotFrac / 0.35) * alpha
            ctx.fillStyle = isLight
              ? blue
                ? `rgba(29, 78, 216, ${0.85 * spark})`
                : `rgba(24, 23, 21, ${0.55 * spark})`
              : blue
                ? `rgba(110, 175, 255, ${spark})`
                : `rgba(255, 255, 255, ${0.85 * spark})`
            ctx.beginPath()
            ctx.arc(target.x, target.y, blue ? 2.2 : 1.1, 0, TAU)
            ctx.fill()
          }
          if (blue) ctx.restore()
        }
      }

      raf = requestAnimationFrame(draw)
    }

    const refresh = () => {
      cancelAnimationFrame(raf)
      if (disposed || !visible) return
      layout()
      draw(performance.now())
    }

    void document.fonts.ready.then(refresh)
    if (!reduced.matches) {
      canvas.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 420, easing: "ease-out" })
    }
    const themeObserver = new MutationObserver(() => {
      isLight = document.documentElement.dataset.theme === "light"
      if (reduced.matches) refresh()
    })
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    })
    const io = new IntersectionObserver(([entry]) => {
      visible = Boolean(entry?.isIntersecting)
      refresh()
    })
    io.observe(lockup)
    reduced.addEventListener("change", refresh)
    const ro = new ResizeObserver(refresh)
    ro.observe(lockup)
    ro.observe(slot)
    ro.observe(h1)

    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      themeObserver.disconnect()
      reduced.removeEventListener("change", refresh)
      io.disconnect()
      ro.disconnect()
    }
  }, [])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      tabIndex={-1}
      data-hero-electric=""
      className="pointer-events-none absolute left-0 z-20 mix-blend-screen"
    />
  )
}
