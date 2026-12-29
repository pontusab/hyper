"use client"

import { animate, motion, useReducedMotion } from "motion/react"
import { useEffect, useMemo, useRef, useState } from "react"
import data from "@/lib/benchmark-data.json"
import reactData from "@/lib/react-benchmark-data.json"

type Suite = "plaintext" | "json" | "realWorld" | "reactSsr" | "memory" | "bundle"
type Phase = "idle" | "enter" | "ready"

interface Entry {
  readonly id: string
  readonly name: string
  readonly runtime: string
  readonly plaintextRps: number
  readonly jsonRps: number
  readonly paramsQueryRps: number
  readonly jsonPostRps: number
  readonly realWorldRps: number
  readonly reactStreamRps: number | null
  readonly memoryMb: number
  readonly bundleKb: number | null
}

interface SuiteMeta {
  readonly id: Suite
  readonly label: string
  readonly heading: string
  readonly unit: string
  readonly decimals: number
  readonly direction: "higher" | "lower"
  readonly valueOf: (entry: Entry) => number | null
}

const SUITES: readonly SuiteMeta[] = [
  {
    id: "plaintext",
    label: "Plain text",
    heading: "Performance by default.",
    unit: "req/s",
    decimals: 0,
    direction: "higher",
    valueOf: (e) => e.plaintextRps,
  },
  {
    id: "json",
    label: "JSON",
    heading: "Performance by default.",
    unit: "req/s",
    decimals: 0,
    direction: "higher",
    valueOf: (e) => e.jsonRps,
  },
  {
    id: "realWorld",
    label: "Params + POST",
    heading: "Params & JSON POST throughput.",
    unit: "req/s",
    decimals: 0,
    direction: "higher",
    valueOf: (e) => e.realWorldRps,
  },
  {
    id: "reactSsr",
    label: "React SSR",
    heading: "React 19 streaming SSR.",
    unit: "req/s",
    decimals: 0,
    direction: "higher",
    valueOf: (e) => e.reactStreamRps,
  },
  {
    id: "memory",
    label: "Memory",
    heading: "Tiny memory footprint.",
    unit: "MB",
    decimals: 1,
    direction: "lower",
    valueOf: (e) => e.memoryMb,
  },
  {
    id: "bundle",
    label: "Bundle size",
    heading: "Lean by default.",
    unit: "KB",
    decimals: 1,
    direction: "lower",
    valueOf: (e) => e.bundleKb,
  },
]

const REACT_STREAM_BY_ID = new Map<string, number>(
  reactData.results.map((r) => [r.id === "hyper" ? "hyper-aot" : r.id, r.streamingSsr.rps]),
)
const REACT_HTML_BYTES = reactData.results[0]?.streamingSsr.bytes ?? 0

const RESULTS: readonly Entry[] = data.results.map((r) => ({
  ...r,
  reactStreamRps: REACT_STREAM_BY_ID.get(r.id) ?? null,
}))
const EASE = [0.16, 1, 0.3, 1] as const
const ENTER_MS = 1180

function formatNumber(n: number, decimals: number): string {
  if (decimals > 0) {
    return n.toLocaleString("en-US", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    })
  }
  return Math.round(n).toLocaleString("en-US")
}

function hash(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453
  return x - Math.floor(x)
}

function jag(x: number, key: number): number {
  const cell = Math.floor(x)
  const f = x - cell
  const a = hash(cell * 12.9898 + key) * 2 - 1
  const b = hash((cell + 1) * 12.9898 + key) * 2 - 1
  return a + (b - a) * f
}

function Count({
  value,
  decimals,
  play,
  delay,
  duration,
}: {
  readonly value: number
  readonly decimals: number
  readonly play: boolean
  readonly delay: number
  readonly duration: number
}) {
  const reduceMotion = useReducedMotion() === true
  const [shown, setShown] = useState(0)
  const shownRef = useRef(0)

  useEffect(() => {
    if (!play || reduceMotion) {
      shownRef.current = play ? value : 0
      setShown(shownRef.current)
      return
    }
    const controls = animate(shownRef.current, value, {
      duration,
      delay,
      ease: EASE,
      onUpdate: (latest) => {
        shownRef.current = latest
        setShown(latest)
      },
    })
    return () => controls.stop()
  }, [value, play, delay, duration, reduceMotion])

  return <>{formatNumber(play && !reduceMotion ? shown : value, decimals)}</>
}

/**
 * Draws charge racing along the bars, with bolts flicking off the fills.
 * The canvas sits over the bar tracks and ignores pointer events.
 */
function ElectricBars() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    const host = canvas?.parentElement
    if (!canvas || !host) return
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    let raf = 0
    let disposed = false
    const start = performance.now()

    const resize = () => {
      const rect = host.getBoundingClientRect()
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.max(1, Math.round(rect.width * dpr))
      canvas.height = Math.max(1, Math.round(rect.height * dpr))
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }

    const draw = (now: number) => {
      if (disposed) return
      const t = (now - start) / 1000
      const hostRect = host.getBoundingClientRect()
      ctx.clearRect(0, 0, hostRect.width, hostRect.height)

      const fills = host.querySelectorAll<HTMLElement>("[data-bar]")
      for (const fill of fills) {
        const bar = fill.getBoundingClientRect()
        const x = bar.left - hostRect.left
        const y = bar.top - hostRect.top
        const w = bar.width
        const h = bar.height
        if (w < 8) continue
        const hyper = fill.hasAttribute("data-hyper-bar")

        ctx.save()
        ctx.beginPath()
        ctx.rect(x, y, w, h)
        ctx.clip()
        ctx.globalCompositeOperation = "lighter"

        const speed = hyper ? 0.72 : 0.22
        const packets = hyper ? 2 : 1
        for (let p = 0; p < packets; p++) {
          const travel = (t * speed + p / packets) % 1
          const cx = x + travel * w
          const reach = hyper ? 86 : 48
          const glow = ctx.createLinearGradient(cx - reach, 0, cx + reach * 0.28, 0)
          glow.addColorStop(0, "rgba(90, 160, 255, 0)")
          glow.addColorStop(0.55, hyper ? "rgba(120, 180, 255, 0.28)" : "rgba(210, 220, 235, 0.08)")
          glow.addColorStop(0.82, hyper ? "rgba(255, 255, 255, 0.55)" : "rgba(236, 240, 246, 0.16)")
          glow.addColorStop(1, "rgba(255, 255, 255, 0)")
          ctx.fillStyle = glow
          ctx.fillRect(
            Math.max(x, cx - reach),
            y,
            Math.min(reach * 1.28, x + w - Math.max(x, cx - reach)),
            h,
          )
        }

        if (hyper) {
          ctx.beginPath()
          const steps = 28
          for (let s = 0; s <= steps; s++) {
            const u = s / steps
            const px = x + u * w
            const py = y + h / 2 + jag(u * 14 + t * 11, 19) * 3.4
            if (s === 0) ctx.moveTo(px, py)
            else ctx.lineTo(px, py)
          }
          ctx.strokeStyle = "rgba(170, 210, 255, 0.55)"
          ctx.lineWidth = 2.4
          ctx.stroke()
          ctx.strokeStyle = "rgba(255, 255, 255, 0.95)"
          ctx.lineWidth = 0.9
          ctx.stroke()
        }

        ctx.restore()

        if (hyper) {
          const tipX = x + w
          const tipY = y + h / 2
          const pulse = 0.7 + Math.sin(t * 9) * 0.3
          const tip = ctx.createRadialGradient(tipX, tipY, 0, tipX, tipY, 22)
          tip.addColorStop(0, `rgba(255, 255, 255, ${0.95 * pulse})`)
          tip.addColorStop(0.22, `rgba(176, 214, 255, ${0.55 * pulse})`)
          tip.addColorStop(1, "rgba(70, 130, 255, 0)")
          ctx.fillStyle = tip
          ctx.fillRect(tipX - 22, tipY - 22, 44, 44)

          for (let s = 0; s < 10; s++) {
            const key = Math.floor(t * 14) * 17 + s * 9
            const life = 1 - ((t * 14 + s * 0.17) % 1)
            const ang = hash(key) * Math.PI * 2
            const dist = (1 - life) * (10 + hash(key + 1) * 16)
            ctx.fillStyle = `rgba(220, 236, 255, ${0.85 * life})`
            ctx.fillRect(tipX + Math.cos(ang) * dist, tipY + Math.sin(ang) * dist * 0.7, 1.4, 1.4)
          }
        }

        const bolts = hyper ? 4 : 0
        for (let b = 0; b < bolts; b++) {
          const slot = t * (4.2 + b * 0.45) + b * 1.4
          const frac = slot - Math.floor(slot)
          if (frac > 0.38) continue
          const key = Math.floor(slot) * 97 + b * 13
          const life = 1 - frac / 0.38
          const startX = x + w * (0.18 + hash(key) * 0.74)
          const len = 16 + hash(key + 1) * 26
          const up = hash(key + 3) > 0.5
          ctx.beginPath()
          const steps = 9
          for (let s = 0; s <= steps; s++) {
            const u = s / steps
            const px = startX + u * len * 0.55
            const py =
              y +
              h / 2 +
              jag(u * 7 + t * 12, key) * 5 * Math.sin(u * Math.PI) +
              (up ? -1 : 1) * u * 16
            if (s === 0) ctx.moveTo(startX, y + h * (0.28 + hash(key + 4) * 0.44))
            else ctx.lineTo(px, py)
          }
          ctx.lineCap = "round"
          ctx.strokeStyle = `rgba(150, 196, 255, ${0.75 * life})`
          ctx.lineWidth = 2.2
          ctx.stroke()
          ctx.strokeStyle = `rgba(255, 255, 255, ${life})`
          ctx.lineWidth = 0.9
          ctx.stroke()
        }
      }

      raf = requestAnimationFrame(draw)
    }

    resize()
    const ro = new ResizeObserver(resize)
    ro.observe(host)
    raf = requestAnimationFrame(draw)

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
      className="pointer-events-none absolute inset-0 z-10 size-full motion-reduce:hidden"
    />
  )
}

/**
 * Horizontal speed comparison. Bars grow in on view, then tween when the suite changes.
 */
export function Benchmark() {
  const [suite, setSuite] = useState<Suite>("plaintext")
  const [phase, setPhase] = useState<Phase>("idle")
  const sectionRef = useRef<HTMLElement | null>(null)
  const reduceMotion = useReducedMotion() === true

  useEffect(() => {
    const el = sectionRef.current
    if (!el) return
    if (reduceMotion) {
      setPhase("ready")
      return
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return
        setPhase("enter")
        io.disconnect()
      },
      { threshold: 0.22, rootMargin: "0px 0px -8% 0px" },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [reduceMotion])

  useEffect(() => {
    if (phase !== "enter") return
    const id = window.setTimeout(() => setPhase("ready"), ENTER_MS + RESULTS.length * 70)
    return () => window.clearTimeout(id)
  }, [phase])

  const activeSuite = useMemo(() => SUITES.find((s) => s.id === suite) ?? SUITES[0]!, [suite])

  const ranked = useMemo(() => {
    const items = RESULTS.flatMap((entry) => {
      const value = activeSuite.valueOf(entry)
      return value === null ? [] : [{ entry, value }]
    })
    return items.sort((a, b) =>
      activeSuite.direction === "higher" ? b.value - a.value : a.value - b.value,
    )
  }, [activeSuite])

  const maxValue = useMemo(
    () => ranked.reduce((acc, item) => Math.max(acc, item.value), 1),
    [ranked],
  )
  const hyperLeads =
    activeSuite.direction === "higher" &&
    ranked[0]?.entry.id === "hyper-aot" &&
    ranked[1] &&
    ranked[0].value > ranked[1].value
  const heading =
    activeSuite.direction === "higher" && hyperLeads
      ? "Performance by default."
      : activeSuite.heading
  const play = phase !== "idle"
  const entrance = phase === "enter"
  const barDuration = reduceMotion ? 0 : entrance ? 1.18 : 0.72

  return (
    <section ref={sectionRef} id="benchmarks" className="home-section">
      <div className="home-heading">
        <h2>{heading}</h2>

        <div className="home-tabs" role="tablist" aria-label="Benchmark suite">
          {SUITES.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={suite === s.id}
              onClick={() => setSuite(s.id)}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>

      <div className="relative space-y-4 overflow-visible">
        {ranked.map(({ entry, value }, idx) => {
          const rawPct = (value / maxValue) * 100
          const pct = activeSuite.direction === "lower" ? Math.max(3, rawPct) : rawPct
          const isHyper = entry.id === "hyper-aot"
          const delay = entrance ? idx * 0.055 : 0

          return (
            <div
              key={entry.id}
              className="grid grid-cols-[5.5rem_1fr_5.75rem] items-center gap-3 sm:grid-cols-[204px_1fr_124px] sm:gap-5"
            >
              <div className="flex items-baseline gap-2 truncate">
                <span
                  className={`truncate text-sm ${
                    isHyper ? "font-medium text-white" : "text-zinc-400"
                  }`}
                >
                  {entry.name}
                </span>
                <span className="hidden font-mono text-[11px] text-zinc-600 sm:inline">
                  {entry.runtime}
                </span>
              </div>

              <div className="bench-track relative h-9 w-full overflow-visible">
                <motion.div
                  data-bar=""
                  data-hyper-bar={isHyper ? "" : undefined}
                  initial={false}
                  animate={{ width: play ? `${pct}%` : "0%" }}
                  transition={{
                    duration: barDuration,
                    delay: reduceMotion ? 0 : delay,
                    ease: EASE,
                  }}
                  className={`bench-fill relative h-full overflow-hidden ${
                    isHyper ? "bench-fill-hyper" : "bench-fill-other"
                  }`}
                >
                  {isHyper ? (
                    <>
                      <span className="bench-core" />
                      <span className="bench-tip" />
                    </>
                  ) : null}
                </motion.div>
              </div>

              <div
                className={`text-right font-mono text-xs tabular-nums sm:text-[13px] ${
                  isHyper ? "font-medium text-white" : "text-zinc-500"
                }`}
              >
                <Count
                  value={value}
                  decimals={activeSuite.decimals}
                  play={play}
                  delay={reduceMotion ? 0 : delay}
                  duration={barDuration || 0.01}
                />
                <span className="ml-1 text-[10px] text-zinc-500">{activeSuite.unit}</span>
              </div>
            </div>
          )
        })}
        <ElectricBars />
      </div>

      <p className="mt-8 text-center font-mono text-[11px] text-zinc-600">
        {suite === "reactSsr" ? (
          <>
            {reactData.hardware} · React {reactData.reactVersion} · Bun {reactData.bunVersion} ·
            Node {reactData.nodeVersion} · {reactData.methodology.connections} conns ·{" "}
            {reactData.methodology.trials} trials × {reactData.methodology.durationMs / 1000}s ·
            Streaming SSR ({REACT_HTML_BYTES.toLocaleString("en-US")} B HTML)
          </>
        ) : (
          <>
            {data.cpuModel} · Bun {data.bunVersion} · Node {data.nodeVersion} · {data.serverWorkers}{" "}
            worker · {data.connections} conns · {data.trials} trials × {data.durationMs / 1000}s ·
            Plain text 16× pipelined
          </>
        )}
      </p>
    </section>
  )
}
