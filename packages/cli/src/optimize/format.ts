/**
 * Human TTY, structured JSON, and token-efficient agent Markdown formatters
 * for `hyper optimize`.
 *
 * The human formatter reuses Hyper's signature chrome -> electric-cyan gradient,
 * symmetric electric-pulse hairline (`banner.ts`), and rail/table primitives
 * (`ui/ansi.ts`, `ui/output.ts`) with full 24-bit/256/16/`NO_COLOR`/ASCII fallback.
 */

import {
  type ColorDepth,
  detectColorDepth,
  renderBrandTitle,
  renderPulseHairline,
} from "../banner.ts"
import {
  type CliMode,
  type UI,
  type Styler,
  formatDuration,
  formatNumber,
  padEndAnsi,
  sanitizeTerminal,
  terminalWidth,
  visibleWidth,
} from "../ui/index.ts"
import type {
  EnrichedRouteProfile,
  PerfFinding,
  PerfImpact,
  PerfReport,
  PerfSafety,
  RoutePerfTier,
} from "./types.ts"

const TIER_ORDER: readonly RoutePerfTier[] = [
  "native-static",
  "native-direct-pure",
  "native-json-post-pure",
  "native-direct-ctx",
  "native-json-post",
  "native-lifecycle",
  "fetch-fallback",
]

const TIER_SHORT: Readonly<Record<RoutePerfTier, string>> = {
  "native-static": "native static",
  "native-direct-pure": "native pure",
  "native-json-post-pure": "native post pure",
  "native-direct-ctx": "native ctx",
  "native-json-post": "native post",
  "native-lifecycle": "lifecycle",
  "fetch-fallback": "fetch fallback",
}

function colorizeTier(
  tier: RoutePerfTier,
  text: string,
  bold: boolean,
  s: Styler,
  depth: ColorDepth,
): string {
  if (!s.enabled) return text
  switch (tier) {
    case "native-static":
      return depth === "truecolor"
        ? `\x1b[${bold ? "1;" : ""}38;2;140;224;255m${text}\x1b[0m`
        : bold
          ? s.bold(s.cyan(text))
          : s.cyan(text)
    case "native-direct-pure":
    case "native-json-post-pure":
      return bold ? s.bold(s.green(text)) : s.green(text)
    case "native-direct-ctx":
    case "native-json-post":
      return depth === "truecolor" ? `\x1b[38;2;99;164;255m${text}\x1b[0m` : s.blue(text)
    case "native-lifecycle":
      return s.yellow(text)
    case "fetch-fallback":
      return bold ? s.bold(s.red(text)) : s.red(text)
  }
}

function styleTier(tier: RoutePerfTier, s: Styler, depth: ColorDepth): string {
  const glyph = s.unicode
    ? tier === "native-static"
      ? "⚡"
      : tier === "native-direct-pure" || tier === "native-json-post-pure"
        ? "◆"
        : tier === "native-direct-ctx" || tier === "native-json-post"
          ? "◇"
          : tier === "native-lifecycle"
            ? "●"
            : "▲"
    : tier === "fetch-fallback"
      ? "!"
      : "*"
  return colorizeTier(tier, `${glyph} ${tier}`, true, s, depth)
}

function styleBarSegment(tier: RoutePerfTier, chars: string, s: Styler, depth: ColorDepth): string {
  return colorizeTier(tier, chars, false, s, depth)
}

function renderTierSpectrumBar(
  byTier: Readonly<Record<RoutePerfTier, number>>,
  total: number,
  width: number,
  s: Styler,
  depth: ColorDepth,
): string {
  const barWidth = Math.max(16, Math.min(48, width - 4))
  const ch = s.unicode ? "━" : "="
  if (total === 0) return s.gray(ch.repeat(barWidth))

  const nonZero = TIER_ORDER.filter((t) => byTier[t] > 0)
  const counts = new Map<RoutePerfTier, number>()
  let allocated = 0
  for (const t of nonZero) {
    const share = Math.max(1, Math.round((byTier[t] / total) * barWidth))
    counts.set(t, share)
    allocated += share
  }
  // Adjust largest bucket to hit exact `barWidth`.
  if (allocated !== barWidth && nonZero.length > 0) {
    let largest = nonZero[0]!
    for (const t of nonZero) {
      if ((counts.get(t) ?? 0) > (counts.get(largest) ?? 0)) largest = t
    }
    counts.set(largest, Math.max(1, (counts.get(largest) ?? 1) + (barWidth - allocated)))
  }

  return nonZero.map((t) => styleBarSegment(t, ch.repeat(counts.get(t) ?? 0), s, depth)).join("")
}

function renderImpactBadge(impact: PerfImpact, s: Styler): string {
  if (impact === "high") return s.bold(s.red("HIGH"))
  if (impact === "medium") return s.bold(s.yellow("MED "))
  return s.bold(s.cyan("LOW "))
}

function renderSafetyPill(safety: PerfSafety, s: Styler): string {
  if (safety === "safe") return s.green("[safe]")
  if (safety === "architecture") return s.magenta("[arch]")
  return s.yellow("[tradeoff]")
}

function wrapText(text: string, maxWidth: number): string[] {
  const clean = sanitizeTerminal(text)
  if (maxWidth <= 12 || clean.length <= maxWidth) return [clean]
  const words = clean.split(/\s+/)
  const lines: string[] = []
  let cur = ""
  for (const w of words) {
    if (!cur) {
      cur = w
    } else if (cur.length + 1 + w.length <= maxWidth) {
      cur += ` ${w}`
    } else {
      lines.push(cur)
      cur = w
    }
  }
  if (cur) lines.push(cur)
  return lines
}

function formatOverheadCell(us: number, s: Styler): string {
  if (us <= 0) return s.green("0 µs")
  if (us < 0.5) return s.cyan(`+${us} µs`)
  if (us < 2.0) return s.yellow(`+${us} µs`)
  return s.red(`+${us} µs`)
}

function formatBenchBar(p50Us: number, maxP50Us: number, compact: boolean, s: Styler): string {
  const slots = compact ? 4 : 8
  const labelW = compact ? 6 : 8
  const fill = maxP50Us > 0 ? Math.max(1, Math.round((p50Us / maxP50Us) * slots)) : 1
  const full = s.unicode ? "█" : "#"
  const empty = s.unicode ? "░" : "."
  const bar = full.repeat(fill) + empty.repeat(Math.max(0, slots - fill))
  const styledBar = p50Us >= 1000 ? s.red(bar) : p50Us >= 100 ? s.yellow(bar) : s.cyan(bar)
  const label = p50Us >= 1000 ? `${(p50Us / 1000).toFixed(2)}ms` : `${p50Us}µs`
  return `${padEndAnsi(s.bold(label), labelW)} ${styledBar}`
}

function formatTarget(f: PerfFinding): string {
  if (f.location && f.route) return `${f.location.file}:${f.location.line} (${f.route})`
  if (f.location) return `${f.location.file}:${f.location.line}`
  if (f.routes && f.routes.length > 1) return `${f.routes[0]} (+${f.routes.length - 1} more)`
  return f.route ?? "app"
}

/** Render the signature on-brand Hyper human terminal report. */
export function renderHumanReport(report: PerfReport, ui: UI, s: Styler, mode: CliMode): void {
  const out = (line = ""): void => {
    process.stdout.write(`${line}\n`)
  }

  if (mode.quiet) {
    for (const f of report.findings) {
      out(
        `${f.impact.toUpperCase().padEnd(6)} ${f.id.padEnd(28)} ${formatTarget(f)}  ${sanitizeTerminal(f.title)}`,
      )
    }
    return
  }

  const cols = Math.min(terminalWidth(process.stdout), 100)
  const depth = detectColorDepth(process.env, s.enabled)
  const dot = s.dim(s.sym.dot)

  // 1. Compact brand header + symmetric electric-pulse hairline
  const leftTitle = `${renderBrandTitle("HYPER", depth)} ${s.bold("optimize")}`
  const rightMeta = `${sanitizeTerminal(report.entry)} ${s.sym.dot} ${report.summary.total} ${report.summary.total === 1 ? "route" : "routes"} ${s.sym.dot} ${formatDuration(report.durationMs)}`
  const gap = Math.max(2, cols - 4 - visibleWidth(leftTitle) - rightMeta.length)
  out(`\n  ${leftTitle}${" ".repeat(gap)}${s.dim(rightMeta)}`)
  out(`  ${renderPulseHairline(Math.max(20, cols - 4), depth, s.unicode)}\n`)

  // 2. Proportional Tier Spectrum Bar + KPI strip
  const spectrum = renderTierSpectrumBar(
    report.summary.byTier,
    report.summary.total,
    cols,
    s,
    depth,
  )
  const legend = TIER_ORDER.filter((t) => report.summary.byTier[t] > 0)
    .map(
      (t) =>
        `${styleBarSegment(t, s.unicode ? "●" : "*", s, depth)} ${s.dim(`${TIER_SHORT[t]} ${report.summary.byTier[t]}`)}`,
    )
    .join("  ")
  out(`  ${spectrum}`)
  if (legend) out(`  ${legend}`)

  const fSum = report.summary.findings
  const findingSummary =
    fSum.total === 0
      ? s.green(`${s.sym.ok} 0 findings`)
      : [
          fSum.high > 0 ? s.red(`${fSum.high} high`) : "",
          fSum.medium > 0 ? s.yellow(`${fSum.medium} med`) : "",
          fSum.low > 0 ? s.cyan(`${fSum.low} low`) : "",
        ]
          .filter(Boolean)
          .join(s.dim(", "))

  const pureCount =
    report.summary.byTier["native-static"] +
    report.summary.byTier["native-direct-pure"] +
    report.summary.byTier["native-json-post-pure"]
  out(
    `  ${s.bold(`Native Bun ${report.summary.nativeCount}/${report.summary.total}`)} ${s.dim(`(${report.summary.nativePct}%)`)}  ${dot}  ${s.bold(`Zero-alloc ${pureCount}/${report.summary.total}`)}  ${dot}  ${findingSummary}\n`,
  )

  // 3. App Runtime Profile Rail (transparent baseline budget for intentional app-wide hooks)
  if (report.runtimeProfile.length > 0) {
    const rail = s.gray(s.sym.bar)
    out(
      `  ${s.gray(s.sym.barStart)}${s.gray(s.sym.hline)} ${s.bold("Runtime Profile")} ${s.dim(`(app-wide hooks · est. +${report.summary.estimatedAppOverheadUs} µs/req)`)}`,
    )
    for (const p of report.runtimeProfile) {
      const cost =
        p.overheadUs === null
          ? s.dim(p.scope)
          : p.overheadUs === 0
            ? s.green("0 µs")
            : s.cyan(`+${p.overheadUs} µs`)
      const tag = p.intentional ? s.dim("intentional") : s.yellow("review")
      out(
        `  ${rail}  ${padEndAnsi(s.bold(sanitizeTerminal(p.name)), 24)} ${padEndAnsi(s.dim(p.hooks.join(", ")), 24)} ${padEndAnsi(cost, 10)} ${tag}`,
      )
    }
    out(`  ${s.gray(s.sym.barEnd)}\n`)
  }

  // 4. Route Compilation Matrix
  if (report.routes.length > 0) {
    const hasBench = report.routes.some((r) => r.bench !== undefined)
    const compact = cols < 92
    const maxP50 = hasBench ? Math.max(...report.routes.map((r) => r.bench?.p50_us ?? 0), 0.1) : 0

    const methodHeader = compact ? "verb" : "method"
    const costHeader = compact ? "cost" : "overhead"
    const headers = hasBench
      ? [methodHeader, "path", "tier", costHeader, "p50", "rps", "hints"]
      : [methodHeader, "path", "tier", costHeader, "hints"]

    const rows = report.routes.map((r: EnrichedRouteProfile) => {
      const hintsCell =
        r.hintCount === 0
          ? s.green(s.sym.ok)
          : s.yellow(`${r.hintCount} ${r.hintCount === 1 ? "hint" : "hints"}`)
      const base = [
        s.method(r.method),
        s.path(sanitizeTerminal(r.path)),
        styleTier(r.tier, s, depth),
        formatOverheadCell(r.estimatedOverheadUs, s),
      ]
      if (hasBench) {
        const p50Cell = r.bench ? formatBenchBar(r.bench.p50_us, maxP50, compact, s) : s.dim("—")
        const rpsCell = r.bench ? s.cyan(`${formatNumber(Math.round(r.bench.rps))}/s`) : s.dim("—")
        return [...base, p50Cell, rpsCell, hintsCell]
      }
      return [...base, hintsCell]
    })

    ui.table(headers, rows, { indent: "  " })
    if (report.benchSkippedRoutes && report.benchSkippedRoutes.length > 0) {
      out(
        `  ${s.dim(`Skipped ${report.benchSkippedRoutes.length} route(s) in --bench (add .example() to benchmark).`)}`,
      )
    }
    out()
  }

  // 5. Prioritized Rail-Framed Finding Cards
  const hasBench = report.routes.some((r) => r.bench !== undefined)
  if (report.findings.length === 0) {
    out(
      `  ${s.green(s.sym.ok)} ${s.bold(`All ${report.summary.total} route(s) are on optimal Hyper/Bun paths.`)}`,
    )
    out(
      hasBench
        ? `  ${s.dim("Next:")} Gate CI with ${s.cmd("hyper optimize --fail-on high --json")}.\n`
        : `  ${s.dim("Next:")} Run ${s.cmd("hyper optimize --bench")} for live latency, or ${s.cmd("--json")} in CI.\n`,
    )
    return
  }

  const rail = s.gray(s.sym.bar)
  const contentW = Math.max(36, cols - 10)
  out(
    `  ${s.bold("Optimization Hints")} ${s.dim(`(${report.findings.length} total, sorted by impact & safety)`)}\n`,
  )

  for (const f of report.findings) {
    const badge = renderImpactBadge(f.impact, s)
    const pill = renderSafetyPill(f.safety, s)
    const target = formatTarget(f)

    out(
      `  ${s.gray(s.sym.barStart)}${s.gray(s.sym.hline)} ${badge}  ${pill}  ${s.dim(f.id)}  ${s.cyan(sanitizeTerminal(target))}`,
    )
    for (const line of wrapText(f.title, contentW)) {
      out(`  ${rail}  ${s.bold(line)}`)
    }
    if (f.currentTier && f.targetTier && f.currentTier !== f.targetTier) {
      out(
        `  ${rail}  ${s.dim("tier:")} ${s.yellow(f.currentTier)} ${s.dim(s.sym.arrow)} ${s.green(f.targetTier)}`,
      )
      for (const [idx, line] of wrapText(f.estimatedGain, contentW - 6).entries()) {
        const prefix = idx === 0 ? `${s.dim("gain: ")}` : "      "
        out(`  ${rail}  ${prefix}${s.green(line)}`)
      }
    } else {
      for (const [idx, line] of wrapText(f.estimatedGain, contentW - 6).entries()) {
        const prefix = idx === 0 ? `${s.dim("gain: ")}` : "      "
        out(`  ${rail}  ${prefix}${s.green(line)}`)
      }
    }

    for (const [idx, line] of wrapText(f.why, contentW - 5).entries()) {
      const prefix = idx === 0 ? `${s.dim("why: ")}` : "     "
      out(`  ${rail}  ${prefix}${line}`)
    }
    for (const [idx, line] of wrapText(f.fix, contentW - 5).entries()) {
      const prefix = idx === 0 ? `${s.dim("fix: ")}` : "     "
      out(`  ${rail}  ${prefix}${line}`)
    }

    if (f.before && f.after) {
      out(`  ${rail}`)
      for (const bLine of f.before.split("\n")) {
        out(`  ${rail}    ${s.red(`- ${sanitizeTerminal(bLine)}`)}`)
      }
      for (const aLine of f.after.split("\n")) {
        out(`  ${rail}    ${s.green(`+ ${sanitizeTerminal(aLine)}`)}`)
      }
    }

    if (f.securityNote) {
      for (const [idx, line] of wrapText(f.securityNote, contentW - 10).entries()) {
        const prefix = idx === 0 ? s.yellow("security: ") : "          "
        out(`  ${rail}  ${prefix}${s.dim(line)}`)
      }
    }
    out(`  ${s.gray(s.sym.barEnd)}\n`)
  }

  // 6. Tailored next step
  const safeHigh = report.findings.filter((f) => f.impact === "high" && f.safety === "safe").length
  const nextText =
    safeHigh > 0
      ? `Apply the ${safeHigh} safe high-impact fix${safeHigh === 1 ? "" : "es"}, then run ${s.cmd("hyper optimize --bench")} to verify.`
      : hasBench
        ? `Apply safe hints above, or run ${s.cmd("hyper optimize --json")} in CI.`
        : `Run ${s.cmd("hyper optimize --bench")} for live latency, or ${s.cmd("--json")} in CI.`
  out(`  ${s.dim("Next:")} ${nextText}\n`)
}

/** Render deterministic `schemaVersion: 1` JSON for CI and programmatic coding agents. */
export function renderJsonReport(report: PerfReport): string {
  return JSON.stringify(report, null, 2)
}

/** Render dense, zero-ANSI Markdown optimized for AI coding agent context windows. */
export function renderAgentReport(report: PerfReport): string {
  const lines: string[] = []
  const s = report.summary
  lines.push(`# Hyper Optimize Report (${report.entry})`)
  lines.push("")
  lines.push(
    `Scorecard: ${s.nativeCount}/${s.total} native Bun routes (${s.nativePct}%), ${s.fastPathCount}/${s.total} fast-path (${s.fastPathPct}%), est. app plugin overhead +${s.estimatedAppOverheadUs} µs/req, findings: ${s.findings.high} high / ${s.findings.medium} medium / ${s.findings.low} low (${s.findings.safe} safe).`,
  )

  if (report.runtimeProfile.length > 0) {
    lines.push("")
    lines.push("## Runtime Profile (App-Wide Hooks)")
    for (const p of report.runtimeProfile) {
      const cost = p.overheadUs === null ? p.scope : `+${p.overheadUs} µs/req`
      lines.push(
        `- \`${p.name}\` [${p.hooks.join(", ")}] — ${cost}${p.intentional ? " (intentional; do not remove)" : ""}`,
      )
    }
  }

  lines.push("")
  lines.push("## Route Compilation Tiers")
  for (const r of report.routes) {
    const benchPart = r.bench ? ` | p50=${r.bench.p50_us}µs rps=${Math.round(r.bench.rps)}/s` : ""
    const blockerPart = r.blockers.length > 0 ? ` | blockers: ${r.blockers.join("; ")}` : ""
    lines.push(
      `- \`${r.method} ${r.path}\` -> \`${r.tier}\` (+${r.estimatedOverheadUs}µs${benchPart})${blockerPart}`,
    )
  }

  lines.push("")
  lines.push("## Actionable Optimization Checklist")
  if (report.findings.length === 0) {
    lines.push("No findings. All routes are on optimal Hyper/Bun paths.")
  } else {
    report.findings.forEach((f, idx) => {
      const target = formatTarget(f)
      const tierUpgrade =
        f.currentTier && f.targetTier && f.currentTier !== f.targetTier
          ? ` (${f.currentTier} -> ${f.targetTier})`
          : ""
      lines.push("")
      lines.push(
        `${idx + 1}. **[${f.impact.toUpperCase()}][${f.safety}] \`${f.id}\`** at \`${target}\`${tierUpgrade}`,
      )
      lines.push(`   - Title: ${f.title}`)
      lines.push(`   - Gain: ${f.estimatedGain}`)
      lines.push(`   - Why: ${f.why}`)
      lines.push(`   - Fix: ${f.fix}`)
      if (f.before && f.after) {
        lines.push("   - Diff:")
        lines.push("     ```ts")
        for (const b of f.before.split("\n")) lines.push(`     // before: ${b}`)
        for (const a of f.after.split("\n")) lines.push(`     // after:  ${a}`)
        lines.push("     ```")
      }
      if (f.securityNote) lines.push(`   - Security note: ${f.securityNote}`)
      lines.push(`   - Verify: \`${f.verify}\``)
    })
  }

  lines.push("")
  lines.push("## Security Guardrails (Do Not Violate)")
  for (const g of report.guardrails) lines.push(`- ${g}`)

  return `${lines.join("\n")}\n`
}
