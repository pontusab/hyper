"use client"

import { Pause, Play, RotateCcw } from "lucide-react"
import {
  type CSSProperties,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { Recording, Span } from "@/lib/terminal-recording"
import { CopyButton } from "./copy-button"
import { CREATE_CMD } from "./create-command"

const COMMANDS = `${CREATE_CMD}
cd app
bun run dev
bunx hyper test
bunx hyper build`

/** Matches the recording, so the window keeps its size while the session loads. */
const COLS = 120
const ROWS = 28
const CHAPTERS = ["Create", "Start", "Test", "Build"]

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
const top = line("50% 0", "1px 50%")
const bottom = line("50% 100%", "1px 50%")
const left = line("0 50%", "50% 1px")
const right = line("100% 50%", "50% 1px")

const GLYPHS: Readonly<Record<string, string>> = {
  "█": INK,
  "▌": half("to left"),
  "▐": half("to right"),
  "▀": half("to top"),
  "▄": half("to bottom"),
  "─": line("0 50%", "100% 1px"),
  "│": vertical,
  "┌": `${right}, ${bottom}`,
  "└": `${right}, ${top}`,
  "├": `${right}, ${vertical}`,
  "╮": `${left}, ${bottom}`,
  "╯": `${left}, ${top}`,
}

function Text({ text }: { readonly text: string }) {
  return (text.match(/[ -~]+|█+|─+|./gu) ?? []).map((run, i) => {
    if (/^[ -~]/.test(run)) return run
    const background = GLYPHS[run[0]!]
    return (
      <span
        key={i}
        className={background ? "terminal-cell terminal-glyph" : "terminal-cell"}
        style={{ width: `${[...run].length}ch`, ...(background && { background }) }}
      >
        {run}
      </span>
    )
  })
}

function spanStyle({ f, b, s, d, u, i }: Span): CSSProperties {
  const fg = f === undefined ? undefined : toCss(f)
  const bg = b === undefined ? undefined : toCss(b)
  return {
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
        <span key={i} style={spanStyle(span)}>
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

  useEffect(() => {
    let cancelled = false
    void import("@/content/terminal-session.json").then((module) => {
      if (cancelled) return
      const session = module.default as unknown as Recording
      setRecording(session)
      if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
        setIndex(session.frames.length - 1)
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
  }, [])

  const lastIndex = recording ? recording.frames.length - 1 : 0
  const finished = recording !== undefined && index === lastIndex
  const running = playing && visible && recording !== undefined && !finished

  useEffect(() => {
    if (!running) return
    const delay = recording.frames[index + 1]!.at - recording.frames[index]!.at
    const timer = setTimeout(() => setIndex(index + 1), delay)
    return () => clearTimeout(timer)
  }, [running, recording, index])

  const lines = useMemo(() => (recording ? linesAt(recording, index) : []), [recording, index])

  // Follow the output unless the reader has scrolled back.
  useLayoutEffect(() => {
    const el = screen.current
    if (el && pinned.current) el.scrollTop = el.scrollHeight
  }, [lines])

  const chapterStart = (chapter: number) => recording?.chapters[chapter]?.frame ?? lastIndex

  const playFrom = (frame: number) => {
    pinned.current = true
    setIndex(frame)
    setPlaying(true)
  }

  const openChapter = (chapter: number) => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      pinned.current = true
      setPlaying(false)
      setIndex(chapter === CHAPTERS.length - 1 ? lastIndex : chapterStart(chapter + 1))
    } else playFrom(chapterStart(chapter))
  }

  const progress = (chapter: number) => {
    if (!recording) return 0
    const at = (frame: number) => recording.frames[frame]!.at
    const start = at(chapterStart(chapter))
    const end = at(chapterStart(chapter + 1))
    return Math.min(1, Math.max(0, (at(index) - start) / (end - start)))
  }

  const cursor = recording?.frames[index]?.cursor
  const [Icon, action] = finished
    ? ([RotateCcw, "Replay"] as const)
    : playing
      ? ([Pause, "Pause"] as const)
      : ([Play, "Play"] as const)

  return (
    <div ref={root} className="overflow-hidden border border-white/10 bg-bg-deep">
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-4 border-b border-white/6 bg-white/[0.03] px-4 py-2.5">
        <div className="flex gap-2" aria-hidden>
          {["#ff5f57", "#febc2e", "#28c840"].map((background) => (
            <span key={background} className="size-3" style={{ background, borderRadius: "50%" }} />
          ))}
        </div>
        <span className="font-mono text-[11px] text-zinc-400">
          zsh
          <span className="max-sm:hidden">
            {" "}
            — {COLS}×{ROWS}
          </span>
        </span>
        <div className="flex items-center justify-end gap-4">
          <button
            type="button"
            aria-label={`${action} terminal session`}
            onClick={() => (finished ? playFrom(0) : setPlaying(!playing))}
            className="cursor-pointer text-zinc-500 transition-colors hover:text-white"
          >
            <Icon className="size-3" />
          </button>
          <CopyButton text={COMMANDS} label="Copy commands" />
        </div>
      </div>

      <div
        ref={screen}
        role="region"
        aria-label="Recorded terminal session: creating, starting, testing, and building a Hyper app"
        tabIndex={0}
        onScroll={({ currentTarget: el }) => {
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 4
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
              style={{ top: `${cursor[0]}lh`, left: `${cursor[1]}ch` }}
            />
          )}
        </div>
      </div>

      <div className="grid grid-cols-4 border-t border-white/6">
        {CHAPTERS.map((name, i) => {
          const current = progress(i) > 0 && (progress(i) < 1 || i === CHAPTERS.length - 1)
          return (
            <button
              key={name}
              type="button"
              aria-current={current ? "step" : undefined}
              onClick={() => openChapter(i)}
              className="relative cursor-pointer py-2.5 font-mono text-[11px] text-zinc-500 transition-colors hover:text-white aria-[current]:text-white"
            >
              <span
                aria-hidden
                className="absolute inset-x-0 -top-px h-px origin-left bg-white/70"
                style={{ transform: `scaleX(${progress(i)})` }}
              />
              {name}
            </button>
          )
        })}
      </div>
    </div>
  )
}
