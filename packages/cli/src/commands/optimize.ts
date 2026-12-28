/**
 * `hyper optimize [entry]` — hybrid performance analyzer combining booted `@hyper/core`
 * route compilation tier introspection, `package-perf.json` overhead budgets, lexer-safe
 * static implementation analysis, and optional live `--bench` profiling.
 *
 * Output formats:
 *   --format human  (default on TTY) — on-brand Hyper visual profiler with tier spectrum,
 *                   runtime profile rail, route table, and before/after finding cards
 *   --format agent  (auto-selected for coding agents) — dense, zero-ANSI Markdown checklist
 *   --json          (or --format json) — deterministic schemaVersion: 1 JSON for CI & agents
 */

import { relative, resolve } from "node:path"
import type { HyperApp } from "@hyper/core"
import { type ParsedArgs, boolFlag, isJson, stringFlag } from "../args.ts"
import { type BenchReport, benchOne, resolveBenchRequest } from "../bench-runner.ts"
import { resolveEntry } from "../entry.ts"
import { loadApp } from "../load-app.ts"
import { analyzeBootedApp } from "../optimize/app-rules.ts"
import { renderAgentReport, renderHumanReport, renderJsonReport } from "../optimize/format.ts"
import { scanProjectSource } from "../optimize/source-rules.ts"
import {
  type EnrichedRouteProfile,
  type OptimizeFormat,
  type PerfFinding,
  type PerfImpact,
  type PerfReport,
  meetsMinImpact,
  sortFindings,
} from "../optimize/types.ts"
import { createUI, resolveMode } from "../ui/index.ts"

export interface OptimizeAppOptions {
  readonly entry?: string
  readonly cwd?: string
  readonly includeSource?: boolean
  readonly bench?: boolean
  readonly benchIterations?: number
  readonly benchWarmup?: number
  readonly routeFilter?: string
  readonly minImpact?: PerfImpact
  readonly failOn?: PerfImpact
}

function parseImpact(raw: string | undefined): PerfImpact | null {
  if (raw === undefined) return null
  const lower = raw.toLowerCase()
  if (lower === "high" || lower === "medium" || lower === "low") return lower
  return null
}

function parseFormat(args: ParsedArgs, isAgent: boolean): OptimizeFormat | null {
  if (isJson(args.flags)) return "json"
  const raw = stringFlag(args.flags, "format", "f")
  if (raw === undefined) return isAgent ? "agent" : "human"
  const lower = raw.toLowerCase()
  if (lower === "human" || lower === "json" || lower === "agent") return lower
  return null
}

function matchesRouteFilter(
  route: { readonly method: string; readonly path: string },
  q: string,
): boolean {
  const lower = q.toLowerCase()
  return (
    route.path.toLowerCase().includes(lower) ||
    `${route.method} ${route.path}`.toLowerCase().includes(lower)
  )
}

function findingMatchesRouteFilter(f: PerfFinding, q: string): boolean {
  if (f.scope === "app" || f.scope === "deps" || f.scope === "build") return true
  const lower = q.toLowerCase()
  if (f.route && f.route.toLowerCase().includes(lower)) return true
  if (f.routes && f.routes.some((r) => r.toLowerCase().includes(lower))) return true
  if (f.location && f.location.file.toLowerCase().includes(lower)) return true
  return false
}

/** Programmatic entry point for analyzing a booted `HyperApp` (+ optional project source & bench). */
export async function optimizeApp(
  app: HyperApp,
  opts: OptimizeAppOptions = {},
): Promise<PerfReport> {
  const t0 = performance.now()
  const cwd = opts.cwd ?? process.cwd()
  const entryAbs = opts.entry ? resolve(cwd, opts.entry) : resolve(cwd, "src/app.ts")
  const entryRel = opts.entry ? relative(cwd, entryAbs) || opts.entry : "src/app.ts"

  const appRes = await analyzeBootedApp(app)
  const mergedFindings: PerfFinding[] = [...appRes.findings]

  // Static source + package.json scan
  if (opts.includeSource !== false) {
    const srcRes = await scanProjectSource(cwd, entryAbs)

    // Attach discovered `file:line` pointers onto matching app-introspection findings
    for (let i = 0; i < mergedFindings.length; i++) {
      const f = mergedFindings[i]!
      if (f.location === undefined && f.route !== undefined) {
        const loc = srcRes.routeLocations.get(f.route)
        if (loc !== undefined) {
          mergedFindings[i] = { ...f, location: loc }
        }
      }
    }
    mergedFindings.push(...srcRes.findings)
  }

  // Optional route filter
  const routeFilter = opts.routeFilter
  const filteredRoutesBase = routeFilter
    ? appRes.routes.filter((r) => matchesRouteFilter(r, routeFilter))
    : appRes.routes

  const minImpact = opts.minImpact ?? "low"
  const filteredFindings = sortFindings(
    mergedFindings.filter(
      (f) =>
        meetsMinImpact(f.impact, minImpact) &&
        (!routeFilter || findingMatchesRouteFilter(f, routeFilter)),
    ),
  )

  // Count per-route hints
  const hintCounts = new Map<string, number>()
  for (const f of filteredFindings) {
    if (f.route) hintCounts.set(f.route, (hintCounts.get(f.route) ?? 0) + 1)
    if (f.routes) {
      for (const r of f.routes) {
        if (r !== f.route) hintCounts.set(r, (hintCounts.get(r) ?? 0) + 1)
      }
    }
  }

  // Optional live in-process micro-benchmark
  const benchByKey = new Map<string, BenchReport>()
  const benchSkippedRoutes: string[] = []
  if (opts.bench) {
    const totalIters = opts.benchIterations ?? 8_000
    const warmup = opts.benchWarmup ?? 1_000
    const routeByKey = new Map(app.routeList.map((r) => [`${r.method} ${r.path}`, r]))
    const runnable = filteredRoutesBase
      .map((r) => {
        const raw = routeByKey.get(`${r.method} ${r.path}`)
        const resolved = raw ? resolveBenchRequest(raw) : null
        if (!resolved) {
          benchSkippedRoutes.push(`${r.method} ${r.path}`)
          return null
        }
        return { key: `${r.method} ${r.path}`, req: resolved }
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)

    const perRouteIters = Math.max(500, Math.floor(totalIters / Math.max(1, runnable.length)))
    for (const item of runnable) {
      const rep = await benchOne(app, item.req.path, item.req.method, {
        iterations: perRouteIters,
        warmup: Math.max(100, Math.floor(warmup / Math.max(1, runnable.length))),
        targetP50: 250,
        targetP95: 800,
        ...(item.req.headers !== undefined && { headers: item.req.headers }),
        ...(item.req.bodyText !== undefined && { bodyText: item.req.bodyText }),
        routePath: item.req.routePath,
        source: item.req.source,
      })
      benchByKey.set(item.key, rep)
    }
  }

  const routes: EnrichedRouteProfile[] = filteredRoutesBase.map((r) => {
    const key = `${r.method} ${r.path}`
    const bench = benchByKey.get(key)
    return {
      ...r,
      hintCount: hintCounts.get(key) ?? 0,
      ...(bench !== undefined && { bench }),
    }
  })

  const highCount = filteredFindings.filter((f) => f.impact === "high").length
  const medCount = filteredFindings.filter((f) => f.impact === "medium").length
  const lowCount = filteredFindings.filter((f) => f.impact === "low").length
  const safeCount = filteredFindings.filter((f) => f.safety === "safe").length

  const top = filteredFindings[0]
  const failOn = opts.failOn
  const ok =
    failOn === undefined ? true : !filteredFindings.some((f) => meetsMinImpact(f.impact, failOn))

  return {
    schemaVersion: 1,
    entry: entryRel,
    durationMs: Math.max(1, Math.round(performance.now() - t0)),
    ok,
    summary: {
      ...appRes.profile.summary,
      findings: {
        total: filteredFindings.length,
        high: highCount,
        medium: medCount,
        low: lowCount,
        safe: safeCount,
      },
      estimatedAppOverheadUs: appRes.estimatedAppOverheadUs,
      ...(top !== undefined && {
        topAction: {
          id: top.id,
          impact: top.impact,
          safety: top.safety,
          title: top.title,
          target: top.location ? `${top.location.file}:${top.location.line}` : (top.route ?? "app"),
        },
      }),
    },
    appFlags: appRes.profile.appFlags,
    runtimeProfile: appRes.runtimeProfile,
    routes,
    findings: filteredFindings,
    ...(opts.bench && benchSkippedRoutes.length > 0 && { benchSkippedRoutes }),
    guardrails: appRes.guardrails,
  }
}

export async function runOptimize(args: ParsedArgs): Promise<number> {
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)

  const format = parseFormat(args, mode.isAgent)
  if (format === null) {
    ui.error(`Invalid --format "${String(args.flags.format ?? args.flags.f)}"`, {
      hint: "Expected one of: human, json, agent.",
    })
    return 2
  }

  const minImpactRaw = stringFlag(args.flags, "min-impact")
  const minImpact = minImpactRaw === undefined ? "low" : parseImpact(minImpactRaw)
  if (minImpact === null) {
    ui.error(`Invalid --min-impact "${minImpactRaw}"`, {
      hint: "Expected one of: high, medium, low.",
    })
    return 2
  }

  const failOnRaw = stringFlag(args.flags, "fail-on")
  const failOn = failOnRaw === undefined ? undefined : parseImpact(failOnRaw)
  if (failOnRaw !== undefined && failOn === null) {
    ui.error(`Invalid --fail-on "${failOnRaw}"`, {
      hint: "Expected one of: high, medium, low.",
    })
    return 2
  }

  const entry = await resolveEntry(args.positional)
  if (!entry) {
    if (format === "json") console.log(JSON.stringify({ error: "no entry file found" }))
    else {
      ui.error("No entry file found", {
        detail: "Tried src/app.ts, app.ts, src/index.ts, index.ts",
        hint: `Run ${ui.err.cmd("hyper optimize src/app.ts")}.`,
      })
    }
    return 2
  }

  const app = await loadApp(entry)
  if (!app) {
    if (format === "json") {
      console.log(JSON.stringify({ error: `no default/named 'app' export in ${entry}` }))
    } else {
      ui.error(`No default or named 'app' export found in ${entry}`)
    }
    return 2
  }

  const doBench = boolFlag(args.flags, "bench")
  const includeSource = args.flags.source !== false && args.flags["no-source"] !== true
  const routeFilter = stringFlag(args.flags, "route", "filter")

  const sp = ui.spinner()
  if (format === "human" && !mode.quiet) {
    sp.start(
      doBench
        ? `Analyzing ${app.routeList.length} route(s) + running micro-benchmarks…`
        : `Analyzing ${app.routeList.length} route(s) and source files…`,
    )
  }

  const report = await optimizeApp(app, {
    entry,
    cwd: process.cwd(),
    includeSource,
    bench: doBench,
    ...(routeFilter !== undefined && { routeFilter }),
    minImpact,
    ...(failOn !== undefined && failOn !== null && { failOn }),
  })
  sp.clear()

  if (format === "json") {
    process.stdout.write(`${renderJsonReport(report)}\n`)
  } else if (format === "agent") {
    process.stdout.write(renderAgentReport(report))
  } else {
    renderHumanReport(report, ui, ui.out, mode)
  }

  return report.ok ? 0 : 1
}
