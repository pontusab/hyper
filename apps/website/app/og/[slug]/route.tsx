import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { ImageResponse } from "next/og"
import { MARK_HEIGHT, MARK_PATH, MARK_WIDTH } from "@/components/hero-mark"
import { INTEGRATION_WORDMARKS } from "@/lib/integration-wordmarks"
import { getOfficialIntegration, OFFICIAL_INTEGRATIONS } from "@/lib/integrations"

export const dynamic = "force-static"
export const dynamicParams = false

const WIDTH = 1200
const HEIGHT = 630
const CX = WIDTH / 2
const CY = 300

const FONTS_DIR = join(process.cwd(), "assets", "og-fonts")

const fontsPromise = readFile(join(FONTS_DIR, "jetbrains-mono-regular.ttf")).then((monoRegular) => [
  { name: "JetBrains Mono", data: monoRegular, weight: 400 as const, style: "normal" as const },
])

/** Parse `minX minY width height` from an SVG viewBox and scale optically for the OG card. */
function sizeWordmark(viewBox: string, opticalHeight: number): { width: number; height: number } {
  const parts = viewBox.trim().split(/\s+/).map(Number)
  const vbW = parts[2] || 100
  const vbH = parts[3] || 24
  const aspect = vbW / vbH
  let height = Math.round(opticalHeight * 3.4)
  let width = Math.round(height * aspect)
  const maxWidth = 520
  if (width > maxWidth) {
    width = maxWidth
    height = Math.round(maxWidth / aspect)
  }
  return { width, height }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface Pt {
  readonly x: number
  readonly y: number
}

/** Recursive midpoint-displacement fractal lightning path matching the WebGPU hero arcs. */
function fractalBolt(
  a: Pt,
  b: Pt,
  jitter: number,
  depth: number,
  rand: () => number,
): readonly Pt[] {
  if (depth === 0) return [a, b]
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len = Math.hypot(dx, dy) || 1
  const nx = -dy / len
  const ny = dx / len
  const offset = (rand() - 0.5) * 2 * jitter
  const mid: Pt = {
    x: (a.x + b.x) / 2 + nx * offset,
    y: (a.y + b.y) / 2 + ny * offset,
  }
  const left = fractalBolt(a, mid, jitter * 0.56, depth - 1, rand)
  const right = fractalBolt(mid, b, jitter * 0.56, depth - 1, rand)
  return [...left.slice(0, -1), ...right]
}

function toPath(pts: readonly Pt[]): string {
  return pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ")
}

interface BoltSpec {
  readonly main: string
  readonly forks: readonly string[]
  readonly tip: Pt
  readonly silver?: boolean
}

function buildHeroBackdrop() {
  const rand = mulberry32(0x48595045)

  // 1. Hyperspace radial tunnel streaks bursting from behind the lockup
  const streaks: {
    x1: number
    y1: number
    x2: number
    y2: number
    o: number
    w: number
    blue: boolean
  }[] = []
  for (let i = 0; i < 165; i++) {
    const angle = rand() * Math.PI * 2
    const cos = Math.cos(angle)
    const sin = Math.sin(angle)
    // Elliptical aspect matching 1200x630 so rays reach the left/right edges cleanly
    const rx = 1.25
    const ry = 0.78
    const r0 = 115 + rand() * 340
    const len = 14 + (r0 / 455) * 64 * (0.45 + rand() * 0.85)
    const x1 = CX + cos * r0 * rx
    const y1 = CY + sin * r0 * ry
    const x2 = CX + cos * (r0 + len) * rx
    const y2 = CY + sin * (r0 + len) * ry
    if (x1 < -40 || x1 > WIDTH + 40 || y1 < -40 || y1 > HEIGHT + 40) continue
    // Fade streaks near top/bottom outer edges so the void stays pitch black
    const edgeFade = Math.max(0.15, 1 - Math.abs(y1 - CY) / 360)
    streaks.push({
      x1,
      y1,
      x2,
      y2,
      o: Number(((0.08 + rand() * 0.34) * edgeFade).toFixed(2)),
      w: Number((0.6 + rand() * 0.85).toFixed(2)),
      blue: rand() < 0.22,
    })
  }

  // 2. Subtle horizontal warp trails behind the wordmark
  const warpLines: { x1: number; x2: number; y: number; o: number; blue: boolean }[] = []
  for (let i = 0; i < 32; i++) {
    const y = 140 + rand() * 320
    const leftSide = i % 2 === 0
    const x1 = leftSide ? rand() * 240 : 720 + rand() * 240
    const x2 = x1 + 90 + rand() * 220
    warpLines.push({
      x1,
      x2,
      y,
      o: Number((0.035 + rand() * 0.065).toFixed(3)),
      blue: rand() < 0.35,
    })
  }

  // 3. Dense micro-particle dust & ember spray clustered around the lockup
  const dust: { cx: number; cy: number; r: number; o: number; blue: boolean }[] = []
  for (let i = 0; i < 290; i++) {
    // 70% concentrated in a tight cloud around the center lockup, 30% ambient dust
    const tight = i < 205
    const angle = rand() * Math.PI * 2
    const spread = tight ? Math.pow(rand(), 0.7) : Math.pow(rand(), 0.5)
    const cx = CX + Math.cos(angle) * spread * (tight ? 390 : 580)
    const cy = CY + Math.sin(angle) * spread * (tight ? 185 : 290)
    if (cx < 10 || cx > WIDTH - 10 || cy < 10 || cy > HEIGHT - 10) continue
    dust.push({
      cx: Number(cx.toFixed(1)),
      cy: Number(cy.toFixed(1)),
      r: Number((0.55 + rand() * (tight ? 1.15 : 0.9)).toFixed(2)),
      o: Number((0.18 + rand() * (tight ? 0.72 : 0.42)).toFixed(2)),
      blue: rand() < 0.24,
    })
  }

  // 4. Fractal branching electric arcs entering from left, right, and lower right
  const makeBolt = (start: Pt, end: Pt, jitter: number, silver = false): BoltSpec => {
    const pts = fractalBolt(start, end, jitter, 5, rand)
    const forks: string[] = []
    for (const frac of [0.28, 0.52, 0.72]) {
      const origin = pts[Math.floor(pts.length * frac)]
      if (!origin) continue
      const dirX = end.x > start.x ? 1 : -1
      const forkEnd: Pt = {
        x: origin.x + dirX * (55 + rand() * 85),
        y: origin.y + (rand() - 0.5) * 120,
      }
      forks.push(toPath(fractalBolt(origin, forkEnd, jitter * 0.45, 3, rand)))
    }
    return { main: toPath(pts), forks, tip: end, silver }
  }

  const bolts: readonly BoltSpec[] = [
    // Primary bright electric cobalt-blue arcs
    makeBolt({ x: -12, y: 348 }, { x: 318, y: 274 }, 34),
    makeBolt({ x: 1212, y: 222 }, { x: 882, y: 288 }, 34),
    // Secondary silver-white hairline filaments (like the homepage OG image)
    makeBolt({ x: -10, y: 212 }, { x: 268, y: 254 }, 26, true),
    makeBolt({ x: 1210, y: 368 }, { x: 928, y: 326 }, 26, true),
    // Faint vertical lower discharge tendril (like the live WebGPU hero)
    makeBolt({ x: 758, y: 636 }, { x: 718, y: 418 }, 24),
  ]

  return { streaks, warpLines, dust, bolts }
}

const BACKDROP = buildHeroBackdrop()

export function generateStaticParams() {
  return OFFICIAL_INTEGRATIONS.map(({ slug }) => ({ slug }))
}

export async function GET(
  _req: Request,
  context: { readonly params: Promise<{ readonly slug: string }> },
) {
  const { slug } = await context.params
  const integration = getOfficialIntegration(slug)
  if (!integration) {
    return new Response("Not found", { status: 404 })
  }

  const fonts = await fontsPromise
  const wordmark = INTEGRATION_WORDMARKS[integration.slug]
  const partnerSize = wordmark ? sizeWordmark(wordmark.viewBox, wordmark.height) : null

  return new ImageResponse(
    <div
      style={{
        position: "relative",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        width: WIDTH,
        height: HEIGHT,
        backgroundColor: "#000000",
        color: "#ffffff",
        overflow: "hidden",
        fontFamily: "JetBrains Mono",
      }}
    >
      {/* Hero-style WebGPU backdrop: deep black void, radial tunnel streaks, dust cloud, fractal bolts */}
      <svg
        width={WIDTH}
        height={HEIGHT}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        fill="none"
        style={{ position: "absolute", inset: 0 }}
      >
        <defs>
          {/* Tight localized plasma glows only where the bolts strike */}
          <radialGradient id="plasma-left" cx="0.25" cy="0.45" r="0.22">
            <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.34" />
            <stop offset="45%" stopColor="#1d4ed8" stopOpacity="0.1" />
            <stop offset="100%" stopColor="#000000" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="plasma-right" cx="0.75" cy="0.46" r="0.22">
            <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.34" />
            <stop offset="45%" stopColor="#1d4ed8" stopOpacity="0.1" />
            <stop offset="100%" stopColor="#000000" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="flare" cx="0.5" cy="0.5" r="0.5">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="1" />
            <stop offset="18%" stopColor="#bfdbfe" stopOpacity="0.7" />
            <stop offset="48%" stopColor="#2563eb" stopOpacity="0.22" />
            <stop offset="100%" stopColor="#000000" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="center-lift" cx="0.5" cy="0.48" r="0.32">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.06" />
            <stop offset="55%" stopColor="#1e3a8a" stopOpacity="0.03" />
            <stop offset="100%" stopColor="#000000" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Localized plasma aura (keeps corners pure #000000) */}
        <rect x="0" y="0" width={WIDTH} height={HEIGHT} fill="url(#center-lift)" />
        <rect x="0" y="0" width={WIDTH} height={HEIGHT} fill="url(#plasma-left)" />
        <rect x="0" y="0" width={WIDTH} height={HEIGHT} fill="url(#plasma-right)" />

        {/* Horizontal warp streaks */}
        {BACKDROP.warpLines.map((l, idx) => (
          <line
            key={`w${idx}`}
            x1={l.x1}
            y1={l.y}
            x2={l.x2}
            y2={l.y}
            stroke={l.blue ? "#60a5fa" : "#ffffff"}
            strokeOpacity={l.o}
            strokeWidth="0.8"
          />
        ))}

        {/* Radial hyperspace tunnel speed-streaks */}
        {BACKDROP.streaks.map((s, idx) => (
          <line
            key={`s${idx}`}
            x1={s.x1}
            y1={s.y1}
            x2={s.x2}
            y2={s.y2}
            stroke={s.blue ? "#93c5fd" : "#e5e7eb"}
            strokeOpacity={s.o}
            strokeWidth={s.w}
            strokeLinecap="round"
          />
        ))}

        {/* Micro-particle dust & ember spray */}
        {BACKDROP.dust.map((d, idx) => (
          <circle
            key={`d${idx}`}
            cx={d.cx}
            cy={d.cy}
            r={d.r}
            fill={d.blue ? "#93c5fd" : "#ffffff"}
            fillOpacity={d.o}
          />
        ))}

        {/* Fractal electric arcs */}
        {BACKDROP.bolts.map((b, idx) => {
          const isVertical = idx === 4
          if (b.silver) {
            return (
              <g key={`b${idx}`}>
                <path
                  d={b.main}
                  stroke="#93c5fd"
                  strokeWidth="4.5"
                  strokeOpacity="0.14"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d={b.main}
                  stroke="#e2e8f0"
                  strokeWidth="1.2"
                  strokeOpacity="0.58"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {b.forks.map((f, fi) => (
                  <path
                    key={fi}
                    d={f}
                    stroke="#cbd5e1"
                    strokeWidth="0.75"
                    strokeOpacity="0.34"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                ))}
              </g>
            )
          }
          return (
            <g key={`b${idx}`} opacity={isVertical ? 0.55 : 1}>
              <path
                d={b.main}
                stroke="#1d4ed8"
                strokeWidth={isVertical ? "10" : "18"}
                strokeOpacity={isVertical ? "0.14" : "0.22"}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d={b.main}
                stroke="#3b82f6"
                strokeWidth={isVertical ? "4.5" : "7.5"}
                strokeOpacity={isVertical ? "0.28" : "0.48"}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d={b.main}
                stroke="#93c5fd"
                strokeWidth={isVertical ? "1.8" : "2.8"}
                strokeOpacity="0.92"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d={b.main}
                stroke="#ffffff"
                strokeWidth={isVertical ? "0.8" : "1.2"}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              {b.forks.map((f, fi) => (
                <g key={fi}>
                  <path
                    d={f}
                    stroke="#2563eb"
                    strokeWidth="3.2"
                    strokeOpacity="0.28"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <path
                    d={f}
                    stroke="#bfdbfe"
                    strokeWidth="0.95"
                    strokeOpacity="0.72"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </g>
              ))}
              {!isVertical && <circle cx={b.tip.x} cy={b.tip.y} r="36" fill="url(#flare)" />}
            </g>
          )
        })}
      </svg>

      {/* Main vertical lockup: HYPER / × / LOGO + NAME */}
      <div
        style={{
          position: "relative",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          marginTop: -12,
        }}
      >
        {/* HYPER metallic wordmark */}
        <svg width="430" height="92" viewBox={`0 0 ${MARK_WIDTH} ${MARK_HEIGHT}`} fill="none">
          <defs>
            <linearGradient id="og-silver" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#ffffff" />
              <stop offset="78%" stopColor="#d4dae4" />
              <stop offset="100%" stopColor="#f1f5f9" />
            </linearGradient>
          </defs>
          <path d={MARK_PATH} fill="url(#og-silver)" />
        </svg>

        {/* × divider */}
        <svg
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          style={{ marginTop: 28, marginBottom: 28 }}
        >
          <path
            d="M5 5L19 19M19 5L5 19"
            stroke="#93c5fd"
            strokeOpacity="0.85"
            strokeWidth="2.2"
            strokeLinecap="square"
          />
        </svg>

        {/* Official partner horizontal wordmark */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {wordmark && partnerSize ? (
            <svg
              width={partnerSize.width}
              height={partnerSize.height}
              viewBox={wordmark.viewBox}
              fill="#ffffff"
            >
              {wordmark.paths.map((p, idx) => (
                <path key={idx} d={p.d} fillRule={p.fillRule} />
              ))}
            </svg>
          ) : (
            <svg width="80" height="80" viewBox={integration.viewBox} fill="#ffffff">
              <path d={integration.path} />
            </svg>
          )}
        </div>
      </div>

      {/* Bottom install bar */}
      <div
        style={{
          position: "absolute",
          bottom: 48,
          left: 56,
          right: 56,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          fontFamily: "JetBrains Mono",
          fontSize: 18,
          fontWeight: 400,
        }}
      >
        <span style={{ color: "#a1a1aa" }}>{`hyper add ${integration.slug}`}</span>
        <span style={{ color: "#71717a", letterSpacing: "0.04em" }}>hyperjs.ai</span>
      </div>
    </div>,
    {
      width: WIDTH,
      height: HEIGHT,
      fonts,
    },
  )
}
