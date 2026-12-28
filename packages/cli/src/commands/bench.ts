/**
 * `hyper bench` — minimal, reproducible in-process latency benchmark.
 */

import { type ParsedArgs, boolFlag, isJson, stringFlag } from "../args.ts"
import { type BenchReport, benchOne, resolveBenchRequest } from "../bench-runner.ts"
import { resolveEntry } from "../entry.ts"
import { loadApp } from "../load-app.ts"
import { createUI, formatNumber, resolveMode } from "../ui/index.ts"

export type { BenchReport }

export async function runBench(args: ParsedArgs): Promise<number> {
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)

  const entry = await resolveEntry(args.positional)
  if (!entry) {
    if (isJson(args.flags)) console.log(JSON.stringify({ error: "no entry file found" }))
    else ui.error("No entry file found", { hint: `Run ${ui.err.cmd("hyper bench src/app.ts")}` })
    return 2
  }
  const app = await loadApp(entry)
  if (!app) {
    ui.error("Entry did not export a Hyper app")
    return 2
  }

  const iterations = readNumber(args.flags.n ?? args.flags.iterations, 20_000)
  const warmup = readNumber(args.flags.warmup, 2_000)
  const targetP50 = readNumber(args.flags.p50, 250)
  const targetP95 = readNumber(args.flags.p95, 800)

  if (boolFlag(args.flags, "tests")) {
    const targets = app.routeList
      .map((r) => resolveBenchRequest(r))
      .filter((t): t is NonNullable<typeof t> => t !== null)
    const sp = ui.spinner()
    if (mode.format === "human" && !mode.quiet) {
      sp.start(`Benchmarking ${targets.length} route(s)…`)
    }
    const reports: BenchReport[] = []
    for (const t of targets) {
      const report = await benchOne(app, t.path, t.method, {
        iterations: Math.max(1_000, Math.floor(iterations / Math.max(1, targets.length))),
        warmup: Math.max(100, Math.floor(warmup / 2)),
        targetP50,
        targetP95,
        ...(t.headers !== undefined && { headers: t.headers }),
        ...(t.bodyText !== undefined && { bodyText: t.bodyText }),
        routePath: t.routePath,
        source: t.source,
      })
      reports.push(report)
    }
    sp.clear()

    const passed = reports.every((r) => r.passed)
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ passed, routes: reports }, null, 2))
    } else {
      const s = ui.out
      ui.table(
        ["status", "method", "path", "p50", "p95", "rps"],
        reports.map((r) => [
          r.passed ? s.green(`${s.sym.ok} PASS`) : s.red(`${s.sym.fail} FAIL`),
          s.method(r.method),
          s.path(r.path),
          `${r.p50_us}µs`,
          `${r.p95_us}µs`,
          `${formatNumber(Math.round(r.rps))}/s`,
        ]),
      )
      console.log(
        `\n${passed ? s.green(`${s.sym.ok} All ${reports.length} route(s) within target`) : s.red(`${s.sym.fail} Benchmark regression detected`)}`,
      )
    }
    return passed ? 0 : 1
  }

  const path = stringFlag(args.flags, "path") ?? app.routeList[0]?.path ?? "/"
  const method = (stringFlag(args.flags, "method", "m") ?? "GET").toUpperCase()
  const sp = ui.spinner()
  if (mode.format === "human" && !mode.quiet) {
    sp.start(`Benchmarking ${method} ${path} (${formatNumber(iterations)} iters)…`)
  }
  const report = await benchOne(app, path, method, { iterations, warmup, targetP50, targetP95 })
  sp.clear()

  if (isJson(args.flags)) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    const s = ui.out
    console.log(`${s.dim("route")}        ${s.method(method)} ${s.path(path)}`)
    console.log(
      `${s.dim("iterations")}   ${formatNumber(iterations)} ${s.dim(`(warmup ${formatNumber(warmup)})`)}`,
    )
    console.log(
      `${s.dim("p50/p95/p99")}  ${s.bold(`${report.p50_us}µs`)} ${s.dim("/")} ${report.p95_us}µs ${s.dim("/")} ${report.p99_us}µs`,
    )
    console.log(
      `${s.dim("throughput")}   ${s.bold(s.cyan(`${formatNumber(Math.round(report.rps))} req/s`))}`,
    )
    console.log(`${s.dim("heap delta")}   ${report.heapUsedDeltaMb} MB`)
    console.log(
      `${s.dim("target")}       p50<=${targetP50}µs p95<=${targetP95}µs ${s.dim("(5% slack)")}`,
    )
    console.log(
      `${s.dim("status")}       ${report.passed ? s.green(`${s.sym.ok} PASS`) : s.red(`${s.sym.fail} FAIL`)}`,
    )
  }
  return report.passed ? 0 : 1
}

function readNumber(flag: string | boolean | undefined, fallback: number): number {
  if (typeof flag === "string") {
    const n = Number.parseInt(flag, 10)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }
  return fallback
}
