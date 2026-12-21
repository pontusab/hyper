'use client'

import { useEffect, useRef } from 'react'
import { MARK_RASTER } from './hyper-hero-gpu'

/**
 * Lightning that strikes from the HYPER wordmark down onto the headline, on by default. Drawn on a
 * transparent 2D canvas over the whole lockup, since the opaque WebGPU canvas renders behind the copy.
 */

const TAU = Math.PI * 2
const BOLTS = 6
const SAMPLES = 28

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

/** Bottom edge of the HYPER wordmark, mapped into the wordmark slot. */
function sampleWordmarkBottom(slot: DOMRect, origin: DOMRect): Point[] {
  const family = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif'
  const W: number = MARK_RASTER.width
  const H: number = MARK_RASTER.height
  const raster = document.createElement('canvas')
  raster.width = W
  raster.height = H
  const ctx = raster.getContext('2d', { willReadFrequently: true })
  if (!ctx) return []
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, W, H)
  ctx.fillStyle = '#fff'
  ctx.font = `900 ${MARK_RASTER.fontSize}px ${family}`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${MARK_RASTER.letterSpacing}px`
  ctx.setTransform(1, 0, MARK_RASTER.skew, 1, W / 2, H / 2)
  ctx.fillText('HYPER', 0, 0)

  const data = ctx.getImageData(0, 0, W, H).data
  const inside = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < W && y < H && (data[(y * W + x) * 4] ?? 0) > 127

  // Ink bounds, so the raster maps onto the slot the same way the SVG viewBox does.
  let minX = W
  let maxX = 0
  let minY = H
  let maxY = 0
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!inside(x, y)) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  const inkW = Math.max(1, maxX - minX)
  const inkH = Math.max(1, maxY - minY)

  const points: Point[] = []
  for (let x = minX; x <= maxX; x += 2) {
    for (let y = maxY; y >= minY; y--) {
      if (!inside(x, y)) continue
      const sx = slot.left - origin.left + ((x - minX) / inkW) * slot.width
      const sy = slot.top - origin.top + ((y - minY) / inkH) * slot.height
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

  const probe = document.createElement('canvas').getContext('2d')
  if (!probe) return []
  probe.font = `${style.fontWeight} ${fontSize}px ${style.fontFamily}`
  const metrics = probe.measureText('Hxg')
  const halfLeading = (lineHeight - (metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent)) / 2

  const range = document.createRange()
  const walker = document.createTreeWalker(h1, NodeFilter.SHOW_TEXT)
  const textNode = walker.nextNode()
  if (!textNode) return []
  const text = textNode.textContent ?? ''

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
      lines.push({ top: r.top, left: r.left, right: r.right, text: text[i] ?? '' })
    }
  }

  const points: Point[] = []
  // Strikes land on the first row only.
  const firstRow = lines.slice().sort((a, b) => a.top - b.top).slice(0, 1)
  for (const line of firstRow) {
    const baseline = line.top - origin.top + halfLeading + metrics.fontBoundingBoxAscent
    const width = Math.ceil((line.right - line.left) + 8)
    const raster = document.createElement('canvas')
    raster.width = Math.max(1, width)
    raster.height = Math.ceil(lineHeight + 8)
    const ctx = raster.getContext('2d', { willReadFrequently: true })
    if (!ctx) continue
    ctx.font = probe.font
    ctx.fillStyle = '#fff'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'alphabetic'
    if ('letterSpacing' in ctx) ctx.letterSpacing = `${letterSpacing}px`
    ctx.fillText(line.text, width / 2 + letterSpacing / 2, baseline - (line.top - origin.top) + 4)

    const data = ctx.getImageData(0, 0, raster.width, raster.height).data
    const inside = (x: number, y: number) =>
      x >= 0 && y >= 0 && x < raster.width && y < raster.height && (data[(y * raster.width + x) * 4 + 3] ?? 0) > 140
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
    const slot = lockup?.querySelector('[data-hero-mark]')
    const h1 = lockup?.querySelector('h1')
    if (!canvas || !lockup || !(slot instanceof HTMLElement) || !h1) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let from: Point[] = []
    let to: Point[] = []
    let raf = 0
    let disposed = false

    const layout = () => {
      const rect = lockup.getBoundingClientRect()
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.max(1, Math.round(rect.width * dpr))
      canvas.height = Math.max(1, Math.round(rect.height * dpr))
      canvas.style.width = `${rect.width}px`
      canvas.style.height = `${rect.height}px`
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      from = sampleWordmarkBottom(slot.getBoundingClientRect(), rect)
      to = sampleHeadlineTop(h1, rect)
    }

    const start = performance.now()
    let nextBlueAt = 4 + Math.random() * 4
    let blueKey = -1
    const draw = (now: number) => {
      if (disposed) return
      const t = (now - start) / 1000
      const rect = lockup.getBoundingClientRect()
      ctx.clearRect(0, 0, rect.width, rect.height)

      if (from.length > 0 && to.length > 0) {
        for (let b = 0; b < BOLTS; b++) {
          const rate = 2.4 + 2.2 * hash(b * 3.1)
          const slotT = t * rate + hash(b * 7.7) * 10
          const slotFrac = slotT - Math.floor(slotT)
          const key = b * 101 + Math.floor(slotT) * 977

          // Pick a fresh strike and keep its color through the fade.
          if (t >= nextBlueAt && slotFrac < 0.15) {
            blueKey = key
            nextBlueAt = t + 4 + Math.random() * 4
          }
          const blue = key === blueKey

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
          const life = slotFrac < 0.7 ? 1 : ((1 - slotFrac) / 0.3) ** 1.2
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
              let freq = 3
              for (let o = 0; o < 4; o++) {
                off += jag(u * freq + t * 2.4 * (1 + o), key + o * 17) * amp
                amp *= 0.5
                freq *= 2.1
              }
              const px = a.x + dx * u + nx * off * pin * len * 0.07
              const py = a.y + dy * u + ny * off * pin * len * 0.07
              if (s === 0) ctx.moveTo(px, py)
              else ctx.lineTo(px, py)
            }
          }

          ctx.lineCap = 'round'
          ctx.lineJoin = 'round'
          trace()
          if (blue) {
            ctx.save()
            ctx.shadowColor = '#1f5fff'
            ctx.shadowBlur = 8 * ctx.getTransform().a
          }
          ctx.strokeStyle = blue
            ? `rgba(31, 95, 255, ${0.95 * alpha})`
            : `rgba(186, 214, 255, ${0.16 * alpha})`
          ctx.lineWidth = blue ? 3 : 2.2
          ctx.stroke()
          ctx.strokeStyle = `rgba(255, 255, 255, ${0.9 * alpha})`
          ctx.lineWidth = blue ? 1 : 0.7
          ctx.stroke()

          // A brief spark where the bolt hits the first row.
          if (slotFrac < 0.35) {
            const spark = (1 - slotFrac / 0.35) * alpha
            ctx.fillStyle = blue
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

    const begin = async () => {
      try {
        await document.fonts.ready
      } catch {
        // Draw with whatever face is available.
      }
      if (disposed) return
      layout()
      raf = requestAnimationFrame(draw)
    }
    void begin()

    const ro = new ResizeObserver(() => layout())
    ro.observe(lockup)
    ro.observe(h1)

    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      ro.disconnect()
    }
  }, [])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      tabIndex={-1}
      className="pointer-events-none absolute inset-0 z-20"
    />
  )
}
