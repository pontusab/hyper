/**
 * Non-interactive terminal output primitives (rails, notes, tables, and spinners)
 * plus shared cursor and line-budget helpers for `@usehyper/cli`.
 */

import {
  type Styler,
  padEndAnsi,
  sanitizeTerminal,
  terminalWidth,
  truncateAnsi,
  truncatePlain,
  visibleWidth,
} from "./ansi.ts"
import type { CliMode } from "./mode.ts"

let cursorHidden = false
let exitHookRegistered = false

export function hideCursor(stream: NodeJS.WriteStream): void {
  if (!stream.isTTY) return
  if (!exitHookRegistered) {
    exitHookRegistered = true
    process.on("exit", () => {
      if (cursorHidden) {
        try {
          process.stderr.write("\x1b[?25h")
        } catch {
          // ignore
        }
      }
    })
  }
  cursorHidden = true
  stream.write("\x1b[?25l")
}

export function showCursor(stream: NodeJS.WriteStream): void {
  if (!stream.isTTY) return
  cursorHidden = false
  stream.write("\x1b[?25h")
}

/** Columns available for a single redrawable line, leaving the last cell empty so the terminal does not wrap. */
export function lineBudget(stream: NodeJS.WriteStream): number {
  return Math.max(8, terminalWidth(stream) - 1)
}

export function fitLine(line: string, stream: NodeJS.WriteStream): string {
  return truncateAnsi(line, lineBudget(stream))
}

export interface SpinnerHandle {
  start(message: string): void
  message(message: string): void
  stop(message?: string): void
  warn(message?: string): void
  fail(message?: string): void
  clear(): void
}

export interface OutputUI {
  intro(title: string, badge?: string): void
  outro(message: string): void
  cancel(message?: string): void
  step(message: string): void
  info(message: string): void
  success(message: string): void
  warn(message: string): void
  error(
    title: string,
    opts?: { detail?: string; hint?: string; suggestions?: readonly string[] },
  ): void
  note(lines: readonly string[], title?: string): void
  table(
    headers: readonly string[],
    rows: readonly (readonly string[])[],
    opts?: { indent?: string; stream?: NodeJS.WriteStream },
  ): void
  spinner(initialMessage?: string): SpinnerHandle
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const
const SPINNER_FRAMES_ASCII = ["|", "/", "-", "\\"] as const

export function createOutputUI(mode: CliMode, out: Styler, err: Styler): OutputUI {
  const writeErr = (s: string): void => {
    if (!mode.quiet && mode.format === "human") process.stderr.write(s)
  }

  const rail = (s: Styler): string => s.gray(s.sym.bar)

  const intro = (title: string, badge?: string): void => {
    if (mode.quiet || mode.format === "json") return
    const pill = badge ? ` ${err.dim(badge)}` : ""
    writeErr(`${err.gray(err.sym.barStart)}  ${err.bgCyan(` ${title} `)}${pill}\n`)
    writeErr(`${rail(err)}\n`)
  }

  const outro = (message: string): void => {
    if (mode.quiet || mode.format === "json") return
    writeErr(`${err.gray(err.sym.barEnd)}  ${err.green(message)}\n\n`)
  }

  const cancel = (message = "Operation cancelled."): void => {
    if (mode.format === "json") return
    process.stderr.write(`${err.gray(err.sym.barEnd)}  ${err.red(message)}\n\n`)
  }

  const step = (message: string): void => {
    if (mode.quiet || mode.format === "json") return
    writeErr(`${err.green(err.sym.stepDone)}  ${message}\n${rail(err)}\n`)
  }

  const info = (message: string): void => {
    if (mode.quiet || mode.format === "json") return
    writeErr(`${err.cyan(err.sym.radioOn)}  ${message}\n${rail(err)}\n`)
  }

  const success = (message: string): void => {
    if (mode.quiet || mode.format === "json") return
    writeErr(`${err.green(err.sym.ok)}  ${message}\n`)
  }

  const warn = (message: string): void => {
    if (mode.format === "json") return
    process.stderr.write(`${err.yellow(err.sym.warn)}  ${err.yellow(message)}\n`)
  }

  const error = (
    title: string,
    opts?: { detail?: string; hint?: string; suggestions?: readonly string[] },
  ): void => {
    if (mode.format === "json") return
    process.stderr.write(`${err.red(err.sym.fail)}  ${err.bold(err.red(title))}\n`)
    if (opts?.detail) {
      process.stderr.write(`   ${err.dim(opts.detail)}\n`)
    }
    if (opts?.suggestions && opts.suggestions.length > 0) {
      const list = opts.suggestions.map((x) => err.cyan(x)).join(err.dim(", "))
      process.stderr.write(`   ${err.dim("Did you mean:")} ${list}${err.dim("?")}\n`)
    }
    if (opts?.hint) {
      process.stderr.write(`   ${err.dim("Hint:")} ${opts.hint}\n`)
    }
  }

  const note = (lines: readonly string[], title = ""): void => {
    if (mode.quiet || mode.format === "json") return
    const maxW = Math.min(terminalWidth() - 6, 86)
    const contentWidths = lines.map((l) => visibleWidth(l))
    const titleW = title ? visibleWidth(title) + 2 : 0
    const innerW = Math.min(maxW, Math.max(36, titleW, ...contentWidths) + 2)

    const topBarLen = Math.max(2, innerW - (title ? visibleWidth(title) + 1 : 0))
    const header = title
      ? `${err.gray(err.sym.barMid)}${err.gray(err.sym.hline)} ${err.bold(title)} ${err.gray(err.sym.hline.repeat(topBarLen))}${err.gray(err.sym.topRight)}`
      : `${err.gray(err.sym.barMid)}${err.gray(err.sym.hline.repeat(innerW + 2))}${err.gray(err.sym.topRight)}`

    writeErr(`${header}\n`)
    writeErr(`${rail(err)}${" ".repeat(innerW + 2)}${rail(err)}\n`)
    for (const line of lines) {
      const padded = padEndAnsi(line, innerW)
      writeErr(`${rail(err)}  ${padded}${rail(err)}\n`)
    }
    writeErr(`${rail(err)}${" ".repeat(innerW + 2)}${rail(err)}\n`)
    writeErr(
      `${err.gray(err.sym.barMid)}${err.gray(err.sym.hline.repeat(innerW + 2))}${err.gray(err.sym.botRight)}\n`,
    )
    writeErr(`${rail(err)}\n`)
  }

  const table = (
    headers: readonly string[],
    rows: readonly (readonly string[])[],
    opts?: { indent?: string; stream?: NodeJS.WriteStream },
  ): void => {
    const stream = opts?.stream ?? process.stdout
    const s = stream === process.stderr ? err : out
    const indent = opts?.indent ?? ""
    if (headers.length === 0) return

    const widths = headers.map((h, i) =>
      Math.max(visibleWidth(h), ...rows.map((r) => visibleWidth(r[i] ?? ""))),
    )

    // Keep last column within terminal width when possible.
    const maxCols = terminalWidth(stream)
    const fixedBeforeLast = indent.length + widths.slice(0, -1).reduce((sum, w) => sum + w + 2, 0)
    const lastMax = Math.max(20, maxCols - fixedBeforeLast - 1)

    const headerLine = headers
      .map((h, i) => (i === headers.length - 1 ? s.dim(h) : padEndAnsi(s.dim(h), widths[i]!)))
      .join("  ")
    stream.write(`${indent}${headerLine}\n`)

    const sepLine = widths
      .map((w, i) => s.gray(s.sym.hline.repeat(i === widths.length - 1 ? Math.min(w, lastMax) : w)))
      .join("  ")
    stream.write(`${indent}${sepLine}\n`)

    for (const row of rows) {
      const line = row
        .map((cell, i) => {
          if (i === headers.length - 1) {
            return truncateAnsi(cell, lastMax)
          }
          return padEndAnsi(cell, widths[i]!)
        })
        .join("  ")
      stream.write(`${indent}${line}\n`)
    }
  }

  const spinner = (initialMessage = ""): SpinnerHandle => {
    let msg = initialMessage
    let timer: ReturnType<typeof setInterval> | null = null
    let frame = 0
    let active = false
    // Animate on a TTY even when color is off: the spinner uses cursor motion, not color.
    const animate = mode.interactive && Boolean(process.stderr.isTTY)
    const frames = mode.unicode ? SPINNER_FRAMES : SPINNER_FRAMES_ASCII

    const renderFrame = (): void => {
      const glyph = err.cyan(frames[frame % frames.length]!)
      frame++
      const budget = lineBudget(process.stderr)
      const prefix = `${glyph}  `
      const text = truncatePlain(sanitizeTerminal(msg), Math.max(1, budget - visibleWidth(prefix)))
      process.stderr.write(`\r\x1b[2K${prefix}${text}`)
    }

    const stopTimer = (): void => {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      if (active && animate) {
        process.stderr.write("\r\x1b[2K")
        showCursor(process.stderr)
      }
      active = false
    }

    return {
      start(m: string) {
        msg = m
        if (mode.quiet || mode.format === "json") return
        if (animate) {
          active = true
          hideCursor(process.stderr)
          renderFrame()
          timer = setInterval(renderFrame, 80)
        }
      },
      message(m: string) {
        msg = m
        if (active && animate) renderFrame()
      },
      stop(finalMsg?: string) {
        stopTimer()
        if (mode.quiet || mode.format === "json") return
        const text = finalMsg ?? msg
        if (text) process.stderr.write(`${err.green(err.sym.stepDone)}  ${text}\n${rail(err)}\n`)
      },
      warn(finalMsg?: string) {
        stopTimer()
        if (mode.format === "json") return
        const text = finalMsg ?? msg
        if (text)
          process.stderr.write(`${err.yellow(err.sym.warn)}  ${err.yellow(text)}\n${rail(err)}\n`)
      },
      fail(finalMsg?: string) {
        stopTimer()
        if (mode.format === "json") return
        const text = finalMsg ?? msg
        if (text) process.stderr.write(`${err.red(err.sym.fail)}  ${err.red(text)}\n`)
      },
      clear() {
        stopTimer()
      },
    }
  }

  return {
    intro,
    outro,
    cancel,
    step,
    info,
    success,
    warn,
    error,
    note,
    table,
    spinner,
  }
}
