"use client"

import {
  type CSSProperties,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { Recording, Span } from "@/lib/terminal-recording"

/** Matches the recording, so the window keeps its size while the session loads. */
const COLS = 84
const ROWS = 26
const CHAPTERS = ["Create", "Start", "Test", "Optimize", "Build"]
/** How long the finished session stays up before it starts over. */
const HOLD_MS = 4000

const ANSI = [
  "#0a0a0a",
  "#f87171",
  "#4ade80",
  "#facc15",
  "#63a4ff",
  "#a5b4fc",
  "#8ce0ff",
  "#e4e8f0",
  "#71717a",
  "#fca5a5",
  "#86efac",
  "#fde047",
  "#93c5fd",
  "#c4b5fd",
  "#a5f3fc",
  "#ffffff",
]

function toCss(color: string | number): string {
  if (typeof color === "string") return color
  if (color < 16) return ANSI[color]!
  if (color >= 232) {
    const gray = 8 + (color - 232) * 10
    return `rgb(${gray} ${gray} ${gray})`
  }
  const cube = color - 16
  const channel = (n: number) => (n === 0 ? 0 : 55 + n * 40)
  return `rgb(${channel(Math.floor(cube / 36))} ${channel(Math.floor(cube / 6) % 6)} ${channel(cube % 6)})`
}

// Terminals draw box and block characters themselves so they join up between cells,
// whatever the font. These backgrounds do the same.
const INK = "linear-gradient(currentColor, currentColor)"
const half = (side: string) => `linear-gradient(${side}, transparent 50%, currentColor 50%)`
const line = (position: string, size: string) => `${INK} ${position} / ${size} no-repeat`
const vertical = line("50% 0", "1px 100%")
// Half a pixel past the middle, so corners close.
const HALF = "calc(50% + 0.5px)"
const top = line("50% 0", `1px ${HALF}`)
const bottom = line("50% 100%", `1px ${HALF}`)
const left = line("0 50%", `${HALF} 1px`)
const right = line("100% 50%", `${HALF} 1px`)

const GLYPHS: Readonly<Record<string, string>> = {
  "█": INK,
  "░": "repeating-linear-gradient(45deg, currentColor 0 1px, transparent 1px 3px)",
  "▌": half("to left"),
  "▐": half("to right"),
  "▀": half("to top"),
  "▄": half("to bottom"),
  "─": line("0 50%", "100% 1px"),
  "━": line("0 50%", "100% 2px"),
  "│": vertical,
  "┌": `${right}, ${bottom}`,
  "└": `${right}, ${top}`,
  "├": `${right}, ${vertical}`,
  "╭": `${right}, ${bottom}`,
  "╰": `${right}, ${top}`,
  "╮": `${left}, ${bottom}`,
  "╯": `${left}, ${top}`,
}

function Text({ text }: { readonly text: string }) {
  return (text.match(/[ -~]+|█+|─+|━+|./gu) ?? []).map((run, i) => {
    if (/^[ -~]/.test(run)) return run
    const background = GLYPHS[run[0]!]
    return (
      <span
        key={i}
        className={background ? "terminal-cell terminal-glyph" : "terminal-cell"}
        style={{
          width: `calc(${[...run].length} * var(--cell))`,
          ...(background && { background }),
        }}
      >
        {run}
      </span>
    )
  })
}

function spanStyle({ t, f, b, s, d, u, i }: Span): CSSProperties {
  const fg = f === undefined ? undefined : toCss(f)
  const bg = b === undefined ? undefined : toCss(b)
  return {
    // An exact width stops rounding in one span from shifting the next.
    width: `calc(${[...t].length} * var(--cell))`,
    color: i ? (bg ?? "var(--color-bg-deep)") : fg,
    background: i ? (fg ?? "#e4e8f0") : bg,
    fontWeight: s && 700,
    opacity: d && 0.55,
    textDecoration: u && "underline",
  }
}

const Line = memo(function Line({ spans }: { readonly spans: readonly Span[] | undefined }) {
  return (
    <div className="terminal-line">
      {spans?.map((span, i) => (
        <span key={i} className="terminal-span" style={spanStyle(span)}>
          <Text text={span.t} />
        </span>
      ))}
    </div>
  )
})

function linesAt(recording: Recording, index: number) {
  const lines: (readonly Span[] | undefined)[] = []
  for (const frame of recording.frames.slice(0, index + 1)) {
    lines.length = frame.rows
    for (const [row, spans] of frame.lines) lines[row] = spans
  }
  return Array.from(lines)
}

/** Replays a real CLI session captured by `scripts/record-terminal.ts`. */
export function Terminal() {
  const [recording, setRecording] = useState<Recording>()
  const [index, setIndex] = useState(0)
  const [playing, setPlaying] = useState(true)
  const [visible, setVisible] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const screen = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const scrollTop = useRef(0)
  const clock = useRef(0)
  const bars = useRef<(HTMLSpanElement | null)[]>([])

  /** Moves the replay clock and draws the progress bars, outside React so they stay smooth. */
  const seek = useCallback((session: Recording, ms: number) => {
    clock.current = ms
    const end = session.frames.at(-1)!.at
    const starts = session.chapters.map((c, i) => (i === 0 ? 0 : session.frames[c.frame]!.at))
    bars.current.forEach((bar, i) => {
      const from = starts[i] ?? end
      const to = starts[i + 1] ?? end
      const done = Math.min(1, Math.max(0, (ms - from) / Math.max(1, to - from)))
      if (bar) bar.style.transform = `scaleX(${done})`
    })
  }, [])

  useEffect(() => {
    let cancelled = false
    void import("@/content/terminal-session.json").then((module) => {
      if (cancelled) return
      const session = module.default as unknown as Recording
      setRecording(session)
      if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
        setIndex(session.frames.length - 1)
        seek(session, session.frames.at(-1)!.at)
        setPlaying(false)
      }
    })
    const observer = new IntersectionObserver(
      ([entry]) => setVisible(entry?.isIntersecting ?? false),
      { threshold: 0.3 },
    )
    observer.observe(root.current!)
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [seek])

  const lastIndex = recording ? recording.frames.length - 1 : 0
  const running = playing && visible && recording !== undefined

  useEffect(() => {
    if (!running) return
    const { frames } = recording
    const end = frames.at(-1)!.at
    let last = performance.now()
    let request = requestAnimationFrame(function tick(now) {
      // Capped, so returning to a background tab doesn't skip ahead.
      const next = clock.current + Math.min(100, Math.max(0, now - last))
      last = now
      // Starts over, unless the reader has scrolled back to look at something.
      seek(recording, next > end + HOLD_MS && pinned.current ? 0 : next)
      setIndex(Math.max(0, frames.filter((frame) => frame.at <= clock.current).length - 1))
      request = requestAnimationFrame(tick)
    })
    return () => cancelAnimationFrame(request)
  }, [running, recording, seek])

  const lines = useMemo(() => (recording ? linesAt(recording, index) : []), [recording, index])

  // Follow the output unless the reader has scrolled back.
  useLayoutEffect(() => {
    const el = screen.current
    if (el && pinned.current) el.scrollTop = el.scrollHeight
  }, [lines])

  const chapterStart = (chapter: number) => recording?.chapters[chapter]?.frame ?? lastIndex

  const show = (frame: number) => {
    pinned.current = true
    setIndex(frame)
    if (recording) seek(recording, recording.frames[frame]!.at)
  }

  const playFrom = (frame: number) => {
    show(frame)
    setPlaying(true)
  }

  const openChapter = (chapter: number) => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setPlaying(false)
      show(chapter === CHAPTERS.length - 1 ? lastIndex : chapterStart(chapter + 1))
    } else playFrom(chapterStart(chapter))
  }

  const activeChapter = Math.max(
    0,
    (recording?.chapters.filter((chapter) => chapter.frame <= index).length ?? 0) - 1,
  )

  const cursor = recording?.frames[index]?.cursor

  return (
    <div ref={root} data-keep-dark="" className="overflow-hidden border border-white/10 bg-bg-deep">
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-4 border-b border-white/6 bg-white/[0.03] px-4 py-2.5">
        <div className="flex gap-2" aria-hidden>
          {["#ff5f57", "#febc2e", "#28c840"].map((background) => (
            <span key={background} className="size-3" style={{ background, borderRadius: "50%" }} />
          ))}
        </div>
        <span className="font-mono text-[11px] text-zinc-400">zsh</span>
      </div>

      <div
        ref={screen}
        role="region"
        aria-label="Recorded terminal session: creating, starting, testing, optimizing, and building a Hyper app"
        tabIndex={0}
        onScroll={({ currentTarget: el }) => {
          // Only scrolling up stops following; layout changes also fire this event.
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 4) pinned.current = true
          else if (el.scrollTop < scrollTop.current) pinned.current = false
          scrollTop.current = el.scrollTop
        }}
        className="terminal-screen"
        style={{ "--cols": COLS, "--rows": ROWS } as CSSProperties}
      >
        <div className="terminal-buffer">
          {lines.map((spans, i) => (
            <Line key={i} spans={spans} />
          ))}
          {cursor && (
            <span
              key={index}
              aria-hidden
              className="terminal-cursor"
              style={{
                top: `calc(${cursor[0]} * var(--row))`,
                left: `calc(${cursor[1]} * var(--cell))`,
              }}
            />
          )}
        </div>
      </div>

      <div className="grid grid-cols-5 border-t border-white/6">
        {CHAPTERS.map((name, i) => (
          <button
            key={name}
            type="button"
            aria-current={i === activeChapter ? "step" : undefined}
            onClick={() => openChapter(i)}
            className="relative cursor-pointer py-2.5 font-mono text-[11px] text-zinc-500 transition-colors hover:text-white aria-[current]:text-white"
          >
            <span
              ref={(bar) => {
                bars.current[i] = bar
              }}
              aria-hidden
              className="absolute inset-x-0 -top-px h-px origin-left bg-white/70 will-change-transform"
              style={{ transform: "scaleX(0)" }}
            />
            {name}
          </button>
        ))}
      </div>
    </div>
  )
}
