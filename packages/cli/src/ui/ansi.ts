/**
 * Zero-dependency ANSI styling, width measurement, and formatting helpers.
 *
 * Every helper takes a `enabled` boolean (or uses a bound `Theme`) so color is
 * cleanly stripped whenever stdout/stderr isn't a TTY or `NO_COLOR` is set.
 */

const ESC = String.fromCharCode(27)
const ANSI_AT = new RegExp(`^${ESC}\\[[0-9;?]*[ -/]*[@-~]`)
// Matches 7-bit/8-bit CSI, OSC (BEL or ST terminated), DCS/APC/PM/SOS, 2-char ESC sequences, and C1 controls.
const TERMINAL_ESCAPE_RE = new RegExp(
  `${ESC}\\][\\s\\S]*?(?:\\x07|${ESC}\\\\)|${ESC}[PX^_][\\s\\S]*?${ESC}\\\\|(?:${ESC}\\[|\\x9b)[0-9;?]*[ -/]*[@-~]|${ESC}[@-Z\\\\-_]|[\\x80-\\x9f]`,
  "g",
)

export function stripAnsi(s: string): string {
  return s.replace(TERMINAL_ESCAPE_RE, "")
}

/**
 * Strip terminal escape sequences (CSI, OSC, DCS/APC/PM/SOS, C1) and unsafe C0 control bytes
 * from untrusted text (such as third-party registry metadata or diff lines) before rendering.
 */
export function sanitizeTerminal(s: string, opts: { readonly multiline?: boolean } = {}): string {
  const withoutEscapes = s.replace(TERMINAL_ESCAPE_RE, "")
  let out = ""
  const allowMulti = opts.multiline === true
  for (let i = 0; i < withoutEscapes.length; i++) {
    const code = withoutEscapes.charCodeAt(i)
    if (code === 127) continue
    if (code < 32) {
      if (allowMulti && (code === 9 || code === 10)) out += withoutEscapes[i]
      continue
    }
    out += withoutEscapes[i]
  }
  return out
}

export function visibleWidth(s: string): number {
  return stripAnsi(s).length
}

export function padEndAnsi(s: string, width: number): string {
  const pad = width - visibleWidth(s)
  return pad > 0 ? s + " ".repeat(pad) : s
}

export function padStartAnsi(s: string, width: number): string {
  const pad = width - visibleWidth(s)
  return pad > 0 ? " ".repeat(pad) + s : s
}

export function truncatePlain(s: string, maxWidth: number): string {
  if (maxWidth <= 1) return s.slice(0, Math.max(0, maxWidth))
  if (s.length <= maxWidth) return s
  return `${s.slice(0, maxWidth - 1)}…`
}

/** Truncate a string to `maxWidth` visible columns, keeping ANSI styles intact. */
export function truncateAnsi(s: string, maxWidth: number): string {
  if (maxWidth <= 0) return ""
  if (visibleWidth(s) <= maxWidth) return s
  const budget = Math.max(0, maxWidth - 1)
  let out = ""
  let width = 0
  let i = 0
  let sawAnsi = false
  while (i < s.length && width < budget) {
    if (s.charCodeAt(i) === 27 && s[i + 1] === "[") {
      const match = s.slice(i).match(ANSI_AT)
      if (match) {
        out += match[0]
        i += match[0].length
        sawAnsi = true
        continue
      }
    }
    out += s[i]
    width++
    i++
  }
  return `${out}…${sawAnsi ? "\x1b[0m" : ""}`
}

/** First clause of a description, shortened for picker hints. */
export function shortHint(text: string, maxWidth = 42): string {
  const first = (text.split(/[.—]/)[0] ?? text).trim()
  return truncatePlain(first, maxWidth)
}

export interface Styler {
  readonly enabled: boolean
  readonly unicode: boolean
  bold(s: string): string
  dim(s: string): string
  italic(s: string): string
  underline(s: string): string
  cyan(s: string): string
  green(s: string): string
  yellow(s: string): string
  red(s: string): string
  magenta(s: string): string
  blue(s: string): string
  gray(s: string): string
  white(s: string): string
  accent(s: string): string
  bgCyan(s: string): string
  inverse(s: string): string
  method(m: string): string
  path(p: string): string
  cmd(c: string): string
  sym: {
    readonly bar: string
    readonly barStart: string
    readonly barEnd: string
    readonly barMid: string
    readonly stepActive: string
    readonly stepDone: string
    readonly stepSubmit: string
    readonly stepCancel: string
    readonly stepError: string
    readonly stepWarn: string
    readonly radioOn: string
    readonly radioOff: string
    readonly checkOn: string
    readonly checkOff: string
    readonly ok: string
    readonly fail: string
    readonly warn: string
    readonly arrow: string
    readonly dot: string
    readonly hline: string
    readonly topRight: string
    readonly botRight: string
  }
}

function wrap(enabled: boolean, open: string, close: string): (s: string) => string {
  if (!enabled) return (s) => s
  return (s) => `\x1b[${open}m${s}\x1b[${close}m`
}

export function createStyler(enabled: boolean, unicode = true): Styler {
  const bold = wrap(enabled, "1", "22")
  const dim = wrap(enabled, "2", "22")
  const italic = wrap(enabled, "3", "23")
  const underline = wrap(enabled, "4", "24")
  const inverse = wrap(enabled, "7", "27")
  const red = wrap(enabled, "31", "39")
  const green = wrap(enabled, "32", "39")
  const yellow = wrap(enabled, "33", "39")
  const blue = wrap(enabled, "34", "39")
  const magenta = wrap(enabled, "35", "39")
  const cyan = wrap(enabled, "36", "39")
  const white = wrap(enabled, "37", "39")
  const gray = wrap(enabled, "90", "39")
  const accent = wrap(enabled, "38;5;39", "39")
  const bgCyan = wrap(enabled, "46;30", "49;39")

  const method = (m: string): string => {
    const up = m.toUpperCase()
    switch (up) {
      case "GET":
        return bold(green(up))
      case "POST":
        return bold(cyan(up))
      case "PUT":
        return bold(yellow(up))
      case "PATCH":
        return bold(magenta(up))
      case "DELETE":
        return bold(red(up))
      default:
        return bold(gray(up))
    }
  }

  const path = (p: string): string => {
    if (!enabled) return p
    return p.replace(/(:[A-Za-z_][A-Za-z0-9_]*|\*)/g, (tok) => bold(cyan(tok)))
  }

  const cmd = (c: string): string => cyan(c)

  const sym = unicode
    ? {
        bar: "│",
        barStart: "┌",
        barEnd: "└",
        barMid: "├",
        stepActive: "◆",
        stepDone: "◇",
        stepSubmit: "◇",
        stepCancel: "■",
        stepError: "▲",
        stepWarn: "▲",
        radioOn: "●",
        radioOff: "○",
        checkOn: "◼",
        checkOff: "◻",
        ok: "✓",
        fail: "✗",
        warn: "▲",
        arrow: "→",
        dot: "·",
        hline: "─",
        topRight: "╮",
        botRight: "╯",
      }
    : {
        bar: "|",
        barStart: "+",
        barEnd: "+",
        barMid: "+",
        stepActive: "*",
        stepDone: "o",
        stepSubmit: "o",
        stepCancel: "x",
        stepError: "!",
        stepWarn: "!",
        radioOn: "*",
        radioOff: "o",
        checkOn: "[x]",
        checkOff: "[ ]",
        ok: "ok",
        fail: "x",
        warn: "!",
        arrow: "->",
        dot: ".",
        hline: "-",
        topRight: "+",
        botRight: "+",
      }

  return {
    enabled,
    unicode,
    bold,
    dim,
    italic,
    underline,
    cyan,
    green,
    yellow,
    red,
    magenta,
    blue,
    gray,
    white,
    accent,
    bgCyan,
    inverse,
    method,
    path,
    cmd,
    sym,
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(1)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1)} MB`
  return `${(mb / 1024).toFixed(2)} GB`
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

export function formatNumber(n: number): string {
  return n.toLocaleString("en-US")
}

export function terminalWidth(stream?: NodeJS.WriteStream): number {
  const cols = stream?.columns ?? process.stderr?.columns ?? process.stdout?.columns
  return typeof cols === "number" && cols >= 20 ? cols : 80
}
