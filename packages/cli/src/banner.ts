/**
 * Signature Hyper terminal wordmark & banner.
 *
 * Matches the `hyperjs.ai` hero mark — bold uppercase `HYPER` with a crisp
 * 0.2 forward italic lean (`███` / `▐██▌` sub-pixel 3-column stems) and a
 * metallic-chrome → electric-ice-blue gradient (`#ffffff` → `#8ce0ff` → `#4f8fff`).
 *
 * Automatically adapts to terminal capabilities:
 *   - 24-bit truecolor (`COLORTERM=truecolor|24bit`) — smooth 2D RGB gradient
 *   - 256-color (`TERM=*256color*`)                  — 5-stop xterm-256 gradient
 *   - 16-color                                       — bold white → bold cyan
 *   - `NO_COLOR` / plain                             — clean monochrome Unicode
 *   - `TERM=dumb` / non-Unicode                      — sharp ASCII fallback
 *
 * Suppressed when `--json`, `--quiet`, `CI`, `HYPER_NO_BANNER`, or non-TTY.
 */

const WORDMARK_UNICODE: readonly string[] = [
  "  ███   ███  ███   ███  ███████▄   ███████  ███████▄ ",
  " ▐██▌  ▐██▌  ▀██▄ ▄██▀ ▐██▌  ▀██▌ ▐██▌     ▐██▌  ▀██▌",
  " █████████     ▀███▀   ███████▀   ██████   ███████▀  ",
  "▐██▌  ▐██▌     ▐██▌   ▐██▌       ▐██▌     ▐██▌  ▀██▄ ",
  "███   ███      ███    ███        ███████  ███    ▀██▌",
]

const WORDMARK_ASCII: readonly string[] = [
  "  ##   ##  ##   ##  ######   ######  ###### ",
  "  ##   ##   ## ##   ##   ##  ##      ##   ##",
  " #########   ###   ######   #####   ######  ",
  " ##   ##     ##    ##       ##      ##  ##  ",
  "##   ##     ##    ##       ######  ##   ##  ",
]

const WORDMARK_WIDTH = 53

type RGB = readonly [number, number, number]

/** Brand stops lifted from `apps/website/app/globals.css` (`--hyper` palette + `hero-silver`). */
const ROW_GRADIENT_LEFT: readonly RGB[] = [
  [255, 255, 255], // #ffffff  pure chrome
  [236, 243, 252], // #ecf3fc  silver frost
  [212, 239, 255], // #d4efff  ice highlight
  [168, 220, 255], // #a8dcff  cool sky
  [132, 194, 255], // #84c2ff  soft electric blue
]

const ROW_GRADIENT_RIGHT: readonly RGB[] = [
  [212, 239, 255], // #d4efff  ice chrome
  [140, 224, 255], // #8ce0ff  hyper cyan
  [99, 164, 255], // #63a4ff  hyper blue
  [79, 143, 255], // #4f8fff  electric cobalt
  [130, 148, 255], // #8294ff  electric indigo
]

const HAIRLINE_EDGE: RGB = [52, 64, 88]
const HAIRLINE_PEAK: RGB = [140, 224, 255]

const ANSI_256_ROWS = [255, 195, 117, 75, 69] as const

export type ColorDepth = "none" | "16" | "256" | "truecolor"

export function detectColorDepth(
  env: NodeJS.ProcessEnv = process.env,
  colorEnabled = true,
): ColorDepth {
  if (!colorEnabled) return "none"
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return "none"
  if (env.TERM === "dumb") return "none"
  const ct = (env.COLORTERM ?? "").toLowerCase()
  if (ct === "truecolor" || ct === "24bit") return "truecolor"
  const term = (env.TERM ?? "").toLowerCase()
  if (
    term.includes("256color") ||
    term.includes("kitty") ||
    term.includes("ghostty") ||
    term.includes("wezterm") ||
    env.TERM_PROGRAM === "iTerm.app" ||
    env.TERM_PROGRAM === "Apple_Terminal" ||
    env.TERM_PROGRAM === "vscode" ||
    env.TERM_PROGRAM === "WarpTerminal"
  ) {
    return ct === "" && env.TERM_PROGRAM === "Apple_Terminal" ? "256" : "truecolor"
  }
  return "16"
}

function lerp(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t)
}

function lerpRgb(a: RGB, b: RGB, t: number): RGB {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]
}

function fgRgb([r, g, b]: RGB, text: string): string {
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`
}

function renderTruecolorRow(line: string, rowIdx: number): string {
  const left = ROW_GRADIENT_LEFT[rowIdx] ?? ROW_GRADIENT_LEFT[0]!
  const right = ROW_GRADIENT_RIGHT[rowIdx] ?? ROW_GRADIENT_RIGHT[0]!
  const len = Math.max(1, line.length - 1)
  let out = ""
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === " ") {
      out += " "
      continue
    }
    const [r, g, b] = lerpRgb(left, right, i / len)
    out += `\x1b[38;2;${r};${g};${b}m${ch}`
  }
  return `${out}\x1b[39m`
}

export function renderPulseHairline(width: number, depth: ColorDepth, unicode: boolean): string {
  const ch = unicode ? "─" : "-"
  if (depth === "none") return ch.repeat(width)
  if (depth === "16") return `\x1b[90m${ch.repeat(width)}\x1b[39m`
  if (depth === "256") return `\x1b[38;5;240m${ch.repeat(width)}\x1b[39m`

  let out = ""
  const mid = (width - 1) / 2
  for (let i = 0; i < width; i++) {
    // Symmetric electric pulse peaking softly at the center.
    const dist = Math.abs(i - mid) / Math.max(1, mid)
    const intensity = Math.max(0, 1 - dist * dist)
    const [r, g, b] = lerpRgb(HAIRLINE_EDGE, HAIRLINE_PEAK, intensity * 0.85)
    out += `\x1b[38;2;${r};${g};${b}m${ch}`
  }
  return `${out}\x1b[39m`
}

/** Style a single-line title in Hyper's signature chrome -> electric-cyan brand gradient. */
export function renderBrandTitle(text: string, depth: ColorDepth): string {
  if (depth === "none") return text
  if (depth === "16") return `\x1b[1;36m${text}\x1b[0m`
  if (depth === "256") return `\x1b[1;38;5;117m${text}\x1b[0m`
  const left: RGB = [255, 255, 255]
  const right: RGB = [140, 224, 255]
  const len = Math.max(1, text.length - 1)
  let out = "\x1b[1m"
  for (let i = 0; i < text.length; i++) {
    const [r, g, b] = lerpRgb(left, right, i / len)
    out += `\x1b[38;2;${r};${g};${b}m${text[i]}`
  }
  return `${out}\x1b[39;22m`
}

function renderHairline(width: number, depth: ColorDepth, unicode: boolean): string {
  return renderPulseHairline(width, depth, unicode)
}

export interface BannerOptions {
  readonly json?: boolean
  readonly quiet?: boolean
  readonly color?: boolean
  readonly unicode?: boolean
  readonly stream?: NodeJS.WriteStream
  readonly depth?: ColorDepth
}

export function renderBanner(version: string, opts: BannerOptions = {}): string {
  const unicode =
    opts.unicode ??
    (process.env.TERM !== "dumb" &&
      (process.platform !== "win32" || Boolean(process.env.WT_SESSION)))
  const colorEnabled = opts.color ?? true
  const depth = opts.depth ?? detectColorDepth(process.env, colorEnabled)
  const art = unicode ? WORDMARK_UNICODE : WORDMARK_ASCII
  const width = unicode ? WORDMARK_WIDTH : art[0]!.length

  const lines: string[] = [""]
  for (let r = 0; r < art.length; r++) {
    const row = art[r]!
    if (depth === "truecolor") {
      lines.push(`  ${renderTruecolorRow(row, r)}`)
    } else if (depth === "256") {
      const code = ANSI_256_ROWS[r] ?? 117
      lines.push(`  \x1b[38;5;${code}m${row}\x1b[39m`)
    } else if (depth === "16") {
      const code = r < 2 ? "1;37" : "1;36"
      lines.push(`  \x1b[${code}m${row}\x1b[0m`)
    } else {
      lines.push(`  ${row}`)
    }
  }

  lines.push(`  ${renderHairline(width, depth, unicode)}`)

  const dot = unicode ? "·" : "-"
  const leftMeta = `v${version} ${dot} Ship insanely fast APIs on Bun`
  const rightMeta = "hyperjs.ai"
  const gap = Math.max(2, width - leftMeta.length - rightMeta.length)

  if (depth === "truecolor") {
    const vStyled = fgRgb([140, 224, 255], `\x1b[1mv${version}\x1b[22m`)
    const dotStyled = fgRgb([92, 102, 122], dot)
    const tagStyled = fgRgb([161, 161, 170], "Ship insanely fast APIs on Bun")
    const urlStyled = fgRgb([99, 164, 255], rightMeta)
    lines.push(`  ${vStyled} ${dotStyled} ${tagStyled}${" ".repeat(gap)}${urlStyled}`)
  } else if (depth === "256" || depth === "16") {
    lines.push(
      `  \x1b[1;36mv${version}\x1b[0m \x1b[90m${dot}\x1b[39m \x1b[2mShip insanely fast APIs on Bun\x1b[22m${" ".repeat(gap)}\x1b[36m${rightMeta}\x1b[39m`,
    )
  } else {
    lines.push(`  ${leftMeta}${" ".repeat(gap)}${rightMeta}`)
  }

  lines.push("")
  return `${lines.join("\n")}\n`
}

export function printBanner(version: string, opts: BannerOptions = {}): void {
  if (opts.json || opts.quiet) return
  if (process.env.CI) return
  if (process.env.HYPER_NO_BANNER) return
  const stream = opts.stream ?? process.stderr
  if (!stream.isTTY && !process.stdout.isTTY) return

  const useColor = opts.color ?? (process.env.NO_COLOR === undefined && process.env.TERM !== "dumb")
  stream.write(renderBanner(version, { ...opts, color: useColor }))
}
