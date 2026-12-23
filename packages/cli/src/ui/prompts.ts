/**
 * Zero-dependency Clack-inspired interactive terminal UI primitives.
 *
 * Design principles (Vercel CLI Guidelines + clig.dev + @clack/prompts):
 *   - Vertical rail aesthetic (`┌`, `│`, `◆`, `◇`, `└`) for cohesive flows.
 *   - Interactive prompts & spinners write to `stderr` so `stdout` stays clean
 *     for piping / machine consumption.
 *   - Always restores terminal cursor visibility (`\x1b[?25h`) and raw mode on
 *     completion, cancel (Esc / Ctrl-C), or process exit.
 *   - Supports searchable grouped multiselect for browsing all 46 components.
 */

import {
  type Styler,
  createStyler,
  padEndAnsi,
  stripAnsi,
  terminalWidth,
  truncateAnsi,
  truncatePlain,
  visibleWidth,
} from "./ansi.ts"
import type { CliMode } from "./mode.ts"

export const CANCEL: unique symbol = Symbol("hyper.cli.cancel")
export type PromptResult<T> = T | typeof CANCEL

export function isCancel(v: unknown): v is typeof CANCEL {
  return v === CANCEL
}

let cursorHidden = false
let exitHookRegistered = false

function hideCursor(stream: NodeJS.WriteStream): void {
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

function showCursor(stream: NodeJS.WriteStream): void {
  if (!stream.isTTY) return
  cursorHidden = false
  stream.write("\x1b[?25h")
}

/** Columns available for a single redrawable line, leaving the last cell empty so the terminal does not wrap. */
function lineBudget(stream: NodeJS.WriteStream): number {
  return Math.max(8, terminalWidth(stream) - 1)
}

function fitLine(line: string, stream: NodeJS.WriteStream): string {
  return truncateAnsi(line, lineBudget(stream))
}

/** Erase `lines` previously rendered lines (starting from current cursor line). */
function clearRendered(stream: NodeJS.WriteStream, lines: number): void {
  if (lines <= 0) return
  // Move cursor to start of line; for each previous line move up and clear.
  let seq = "\r\x1b[2K"
  for (let i = 1; i < lines; i++) {
    seq += "\x1b[1A\r\x1b[2K"
  }
  stream.write(seq)
}

interface KeyEvent {
  readonly name: string
  readonly char: string
  readonly ctrl: boolean
}

function parseKey(chunk: Buffer): KeyEvent {
  const s = chunk.toString("utf8")
  if (s === "\x03") return { name: "ctrl-c", char: "", ctrl: true }
  if (s === "\x04") return { name: "ctrl-d", char: "", ctrl: true }
  if (s === "\x1b") return { name: "escape", char: "", ctrl: false }
  if (s === "\r" || s === "\n") return { name: "return", char: "", ctrl: false }
  if (s === "\x7f" || s === "\b") return { name: "backspace", char: "", ctrl: false }
  if (s === "\t") return { name: "tab", char: "", ctrl: false }
  if (s === " ") return { name: "space", char: " ", ctrl: false }
  if (s === "\x1b[A" || s === "\x1bOA") return { name: "up", char: "", ctrl: false }
  if (s === "\x1b[B" || s === "\x1bOB") return { name: "down", char: "", ctrl: false }
  if (s === "\x1b[C" || s === "\x1bOC") return { name: "right", char: "", ctrl: false }
  if (s === "\x1b[D" || s === "\x1bOD") return { name: "left", char: "", ctrl: false }
  if (s === "\x1b[3~") return { name: "delete", char: "", ctrl: false }
  if (s === "\x1b[H" || s === "\x1bOH" || s === "\x01")
    return { name: "home", char: "", ctrl: true }
  if (s === "\x1b[F" || s === "\x1bOF" || s === "\x05") return { name: "end", char: "", ctrl: true }
  if (s === "\x15") return { name: "ctrl-u", char: "", ctrl: true }
  // Printable characters (single or pasted chunk)
  if (!s.startsWith("\x1b") && s.charCodeAt(0) >= 32) {
    return { name: "char", char: s, ctrl: false }
  }
  return { name: "unknown", char: "", ctrl: false }
}

async function runRawPrompt<T>(
  stream: NodeJS.WriteStream,
  render: () => string[],
  onKey: (key: KeyEvent) => { done: true; value: PromptResult<T> } | { done: false },
  renderFinal: (value: PromptResult<T>) => string[],
): Promise<PromptResult<T>> {
  const stdin = process.stdin
  const wasRaw = stdin.isRaw
  if (stdin.isTTY) stdin.setRawMode(true)
  stdin.resume()
  hideCursor(stream)

  let prevLineCount = 0
  const draw = (lines: string[]): void => {
    clearRendered(stream, prevLineCount)
    stream.write(lines.map((line) => fitLine(line, stream)).join("\n"))
    prevLineCount = lines.length
  }

  draw(render())

  return await new Promise<PromptResult<T>>((resolve) => {
    const onData = (buf: Buffer): void => {
      const key = parseKey(buf)
      if (key.name === "ctrl-c" || key.name === "ctrl-d") {
        finish(CANCEL)
        return
      }
      const res = onKey(key)
      if (res.done) {
        finish(res.value)
      } else {
        draw(render())
      }
    }

    const finish = (value: PromptResult<T>): void => {
      stdin.off("data", onData)
      if (stdin.isTTY) stdin.setRawMode(Boolean(wasRaw))
      stdin.pause()
      draw(renderFinal(value))
      stream.write("\n")
      showCursor(stream)
      resolve(value)
    }

    stdin.on("data", onData)
  })
}

export interface UI {
  readonly mode: CliMode
  readonly out: Styler
  readonly err: Styler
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
  text(opts: TextPromptOptions): Promise<PromptResult<string>>
  confirm(opts: ConfirmPromptOptions): Promise<PromptResult<boolean>>
  select<T extends string>(opts: SelectPromptOptions<T>): Promise<PromptResult<T>>
  multiselect<T extends string>(opts: MultiSelectPromptOptions<T>): Promise<PromptResult<T[]>>
}

export interface SpinnerHandle {
  start(message: string): void
  message(message: string): void
  stop(message?: string): void
  warn(message?: string): void
  fail(message?: string): void
  clear(): void
}

export interface TextPromptOptions {
  readonly message: string
  readonly placeholder?: string
  readonly initialValue?: string
  readonly validate?: (value: string) => string | undefined
}

export interface ConfirmPromptOptions {
  readonly message: string
  readonly initialValue?: boolean
  readonly active?: string
  readonly inactive?: string
}

export interface SelectOption<T extends string> {
  readonly value: T
  readonly label: string
  readonly hint?: string
  readonly group?: string
}

export interface SelectPromptOptions<T extends string> {
  readonly message: string
  readonly options: readonly SelectOption<T>[]
  readonly initialValue?: T
}

export interface MultiSelectPromptOptions<T extends string> {
  readonly message: string
  readonly options: readonly SelectOption<T>[]
  readonly initialValues?: readonly T[]
  readonly required?: boolean
  readonly searchable?: boolean
  readonly pageSize?: number
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const
const SPINNER_FRAMES_ASCII = ["|", "/", "-", "\\"] as const

export function createUI(mode: CliMode): UI {
  const out = createStyler(mode.colorStdout, mode.unicode)
  const err = createStyler(mode.colorStderr, mode.unicode)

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
    const maxCols = terminalWidth()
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
            return visibleWidth(cell) > lastMax && cell === truncatePlain(cell, cell.length)
              ? truncatePlain(cell, lastMax)
              : cell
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
      const text = truncatePlain(stripAnsi(msg), Math.max(1, budget - visibleWidth(prefix)))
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

  const text = async (opts: TextPromptOptions): Promise<PromptResult<string>> => {
    let value = opts.initialValue ?? ""
    let validationErr: string | undefined

    return runRawPrompt<string>(
      process.stderr,
      () => {
        const display =
          value.length > 0
            ? `${value}${err.inverse(" ")}`
            : opts.placeholder
              ? `${err.inverse(opts.placeholder[0]!)}${err.dim(opts.placeholder.slice(1))}`
              : err.inverse(" ")
        const lines = [
          `${err.cyan(err.sym.stepActive)}  ${err.bold(opts.message)}`,
          `${err.cyan(err.sym.bar)}  ${display}`,
        ]
        if (validationErr) {
          lines.push(`${err.yellow(err.sym.barEnd)}  ${err.yellow(validationErr)}`)
        } else {
          lines.push(`${err.cyan(err.sym.barEnd)}`)
        }
        return lines
      },
      (key) => {
        if (key.name === "escape") return { done: true, value: CANCEL }
        if (key.name === "return") {
          const finalVal = value.length > 0 ? value : (opts.placeholder ?? "")
          const errMsg = opts.validate?.(finalVal)
          if (errMsg) {
            validationErr = errMsg
            return { done: false }
          }
          return { done: true, value: finalVal }
        }
        validationErr = undefined
        if (key.name === "backspace") {
          value = value.slice(0, -1)
        } else if (key.name === "ctrl-u") {
          value = ""
        } else if (key.name === "space") {
          value += " "
        } else if (key.name === "char") {
          value += key.char
        }
        return { done: false }
      },
      (res) => {
        if (isCancel(res)) {
          return [
            `${err.red(err.sym.stepCancel)}  ${err.bold(opts.message)}`,
            `${rail(err)}  ${err.dim("cancelled")}`,
            rail(err),
          ]
        }
        return [
          `${err.green(err.sym.stepDone)}  ${err.bold(opts.message)}`,
          `${rail(err)}  ${err.dim(res)}`,
          rail(err),
        ]
      },
    )
  }

  const confirm = async (opts: ConfirmPromptOptions): Promise<PromptResult<boolean>> => {
    let val = opts.initialValue ?? true
    const yesLabel = opts.active ?? "Yes"
    const noLabel = opts.inactive ?? "No"

    return runRawPrompt<boolean>(
      process.stderr,
      () => {
        const y = val
          ? `${err.green(err.sym.radioOn)} ${err.bold(yesLabel)}`
          : `${err.dim(err.sym.radioOff)} ${err.dim(yesLabel)}`
        const n = !val
          ? `${err.green(err.sym.radioOn)} ${err.bold(noLabel)}`
          : `${err.dim(err.sym.radioOff)} ${err.dim(noLabel)}`
        return [
          `${err.cyan(err.sym.stepActive)}  ${err.bold(opts.message)}`,
          `${err.cyan(err.sym.bar)}  ${y}  ${err.dim("/")}  ${n}`,
          `${err.cyan(err.sym.barEnd)}`,
        ]
      },
      (key) => {
        if (key.name === "escape") return { done: true, value: CANCEL }
        if (key.name === "return") return { done: true, value: val }
        if (
          key.name === "left" ||
          key.name === "right" ||
          key.name === "tab" ||
          key.name === "space"
        ) {
          val = !val
        } else if (key.char.toLowerCase() === "y") {
          return { done: true, value: true }
        } else if (key.char.toLowerCase() === "n") {
          return { done: true, value: false }
        }
        return { done: false }
      },
      (res) => {
        if (isCancel(res)) {
          return [
            `${err.red(err.sym.stepCancel)}  ${err.bold(opts.message)}`,
            `${rail(err)}  ${err.dim("cancelled")}`,
            rail(err),
          ]
        }
        return [
          `${err.green(err.sym.stepDone)}  ${err.bold(opts.message)}`,
          `${rail(err)}  ${err.dim(res ? yesLabel : noLabel)}`,
          rail(err),
        ]
      },
    )
  }

  const select = async <T extends string>(
    opts: SelectPromptOptions<T>,
  ): Promise<PromptResult<T>> => {
    const items = opts.options
    let cursor = Math.max(
      0,
      opts.initialValue ? items.findIndex((o) => o.value === opts.initialValue) : 0,
    )

    return runRawPrompt<T>(
      process.stderr,
      () => {
        const lines = [`${err.cyan(err.sym.stepActive)}  ${err.bold(opts.message)}`]
        for (let i = 0; i < items.length; i++) {
          const item = items[i]!
          const active = i === cursor
          const radio = active ? err.green(err.sym.radioOn) : err.dim(err.sym.radioOff)
          const label = active ? err.bold(item.label) : err.dim(item.label)
          const hint = active && item.hint ? `  ${err.dim(item.hint)}` : ""
          lines.push(`${err.cyan(err.sym.bar)}  ${radio} ${label}${hint}`)
        }
        lines.push(`${err.cyan(err.sym.barEnd)}`)
        return lines
      },
      (key) => {
        if (key.name === "escape") return { done: true, value: CANCEL }
        if (key.name === "return") return { done: true, value: items[cursor]!.value }
        if (key.name === "up" || key.char === "k") {
          cursor = (cursor - 1 + items.length) % items.length
        } else if (key.name === "down" || key.char === "j") {
          cursor = (cursor + 1) % items.length
        }
        return { done: false }
      },
      (res) => {
        if (isCancel(res)) {
          return [
            `${err.red(err.sym.stepCancel)}  ${err.bold(opts.message)}`,
            `${rail(err)}  ${err.dim("cancelled")}`,
            rail(err),
          ]
        }
        const chosen = items.find((o) => o.value === res)
        return [
          `${err.green(err.sym.stepDone)}  ${err.bold(opts.message)}`,
          `${rail(err)}  ${err.dim(chosen?.label ?? res)}`,
          rail(err),
        ]
      },
    )
  }

  const multiselect = async <T extends string>(
    opts: MultiSelectPromptOptions<T>,
  ): Promise<PromptResult<T[]>> => {
    const selected = new Set<T>(opts.initialValues ?? [])
    const pageSize = opts.pageSize ?? 12
    const searchable = opts.searchable !== false
    let query = ""
    let cursor = 0
    let validationErr: string | undefined

    const filtered = (): readonly SelectOption<T>[] => {
      if (!query) return opts.options
      const q = query.toLowerCase()
      return opts.options.filter(
        (o) =>
          o.label.toLowerCase().includes(q) ||
          o.value.toLowerCase().includes(q) ||
          (o.hint?.toLowerCase().includes(q) ?? false) ||
          (o.group?.toLowerCase().includes(q) ?? false),
      )
    }

    return runRawPrompt<T[]>(
      process.stderr,
      () => {
        const list = filtered()
        if (cursor >= list.length) cursor = Math.max(0, list.length - 1)

        const lines = [`${err.cyan(err.sym.stepActive)}  ${err.bold(opts.message)}`]
        if (searchable) {
          const filterDisplay = query
            ? `${err.cyan(query)}${err.inverse(" ")}`
            : err.dim("Type to filter…")
          lines.push(`${err.cyan(err.sym.bar)}  ${filterDisplay}`)
        }

        if (list.length === 0) {
          lines.push(`${err.cyan(err.sym.bar)}  ${err.dim("No matching items")}`)
        } else {
          const half = Math.floor(pageSize / 2)
          let winStart = Math.max(0, cursor - half)
          const winEnd = Math.min(list.length, winStart + pageSize)
          winStart = Math.max(0, winEnd - pageSize)

          if (winStart > 0) {
            lines.push(`${err.cyan(err.sym.bar)}  ${err.dim(`↑ ${winStart} more above`)}`)
          }

          let lastGroup: string | undefined
          const maxLabelW = Math.min(24, Math.max(10, ...list.map((o) => o.label.length)))
          const maxHintW = Math.max(16, terminalWidth() - maxLabelW - 14)

          for (let i = winStart; i < winEnd; i++) {
            const item = list[i]!
            if (item.group && item.group !== lastGroup) {
              lastGroup = item.group
              lines.push(`${err.cyan(err.sym.bar)}  ${err.dim(err.bold(item.group))}`)
            }
            const isCursor = i === cursor
            const isChecked = selected.has(item.value)
            const box = isChecked ? err.green(err.sym.checkOn) : err.dim(err.sym.checkOff)
            const pointer = isCursor ? err.cyan("›") : " "
            const label = isCursor
              ? err.bold(item.label.padEnd(maxLabelW))
              : isChecked
                ? item.label.padEnd(maxLabelW)
                : err.dim(item.label.padEnd(maxLabelW))
            const hint =
              isCursor && item.hint ? `  ${err.dim(truncatePlain(item.hint, maxHintW))}` : ""
            lines.push(`${err.cyan(err.sym.bar)} ${pointer}${box} ${label}${hint}`)
          }

          if (winEnd < list.length) {
            lines.push(
              `${err.cyan(err.sym.bar)}  ${err.dim(`↓ ${list.length - winEnd} more below`)}`,
            )
          }
        }

        if (validationErr) {
          lines.push(`${err.yellow(err.sym.barEnd)}  ${err.yellow(validationErr)}`)
        } else {
          const enter =
            selected.size > 0
              ? `enter to add ${selected.size}`
              : opts.required
                ? "enter to confirm"
                : "enter to skip"
          const footer = `space to select ${err.sym.dot} ${enter}`
          lines.push(`${err.cyan(err.sym.barEnd)}  ${err.dim(footer)}`)
        }
        return lines
      },
      (key) => {
        const list = filtered()
        if (key.name === "escape") {
          if (query.length > 0) {
            query = ""
            cursor = 0
            return { done: false }
          }
          return { done: true, value: CANCEL }
        }
        if (key.name === "return") {
          if (opts.required && selected.size === 0) {
            validationErr = "Select at least one option (or press Esc to cancel)."
            return { done: false }
          }
          return { done: true, value: [...selected] }
        }
        validationErr = undefined
        if (key.name === "up") {
          if (list.length > 0) cursor = (cursor - 1 + list.length) % list.length
        } else if (key.name === "down") {
          if (list.length > 0) cursor = (cursor + 1) % list.length
        } else if (key.name === "space") {
          const item = list[cursor]
          if (item) {
            if (selected.has(item.value)) selected.delete(item.value)
            else selected.add(item.value)
          }
        } else if (key.name === "backspace" && searchable) {
          query = query.slice(0, -1)
          cursor = 0
        } else if (key.name === "ctrl-u" && searchable) {
          query = ""
          cursor = 0
        } else if (key.name === "tab" || (!searchable && key.char === "a")) {
          const allSelected = list.length > 0 && list.every((o) => selected.has(o.value))
          for (const o of list) {
            if (allSelected) selected.delete(o.value)
            else selected.add(o.value)
          }
        } else if (searchable && key.name === "char") {
          query += key.char
          cursor = 0
        }
        return { done: false }
      },
      (res) => {
        if (isCancel(res)) {
          return [
            `${err.red(err.sym.stepCancel)}  ${err.bold(opts.message)}`,
            `${rail(err)}  ${err.dim("cancelled")}`,
            rail(err),
          ]
        }
        const summary = res.length > 0 ? res.join(", ") : "none"
        return [
          `${err.green(err.sym.stepDone)}  ${err.bold(opts.message)}`,
          `${rail(err)}  ${err.dim(summary)}`,
          rail(err),
        ]
      },
    )
  }

  return {
    mode,
    out,
    err,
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
    text,
    confirm,
    select,
    multiselect,
  }
}
