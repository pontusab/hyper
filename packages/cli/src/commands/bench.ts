/**
 * `hyper bench` — minimal, reproducible in-process latency benchmark.
 */

import { type ParsedArgs, boolFlag, isJson, stringFlag } from "../args.ts"
import { resolveEntry } from "../entry.ts"
import { loadApp } from "../load-app.ts"
import { createUI, formatNumber, resolveMode } from "../ui/index.ts"

export interface BenchReport {
  readonly path: string
  readonly method: string
  readonly iterations: number
  readonly warmup: number
  readonly p50_us: number
  readonly p95_us: number
  readonly p99_us: number
  readonly rps: number
  readonly heapUsedDeltaMb: number
  readonly targetP50Us: number
  readonly targetP95Us: number
  readonly passed: boolean
}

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
    const sp = ui.spinner()
    if (mode.format === "human" && !mode.quiet) {
      sp.start(`Benchmarking ${app.routeList.length} route(s)…`)
    }
    const reports: BenchReport[] = []
    for (const r of app.routeList) {
      if (r.path.includes(":")) continue
      const report = await benchOne(app, r.path, r.method, {
        iterations: Math.max(1_000, Math.floor(iterations / Math.max(1, app.routeList.length))),
        warmup: Math.max(100, Math.floor(warmup / 2)),
        targetP50,
        targetP95,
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

function percentile(sorted: Float64Array, p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor(p * sorted.length))
  return sorted[idx] ?? 0
}
function round(n: number): number {
  return Math.round(n * 100) / 100
}
function readNumber(flag: string | boolean | undefined, fallback: number): number {
  if (typeof flag === "string") {
    const n = Number.parseInt(flag, 10)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }
  return fallback
}

async function benchOne(
  app: NonNullable<Awaited<ReturnType<typeof loadApp>>>,
  path: string,
  method: string,
  opts: {
    readonly iterations: number
    readonly warmup: number
    readonly targetP50: number
    readonly targetP95: number
  },
): Promise<BenchReport> {
  const url = `http://local${path}`
  for (let i = 0; i < opts.warmup; i++) await app.fetch(new Request(url, { method }))
  const samples = new Float64Array(opts.iterations)
  const start = process.memoryUsage().heapUsed
  const t0 = Bun.nanoseconds()
  for (let i = 0; i < opts.iterations; i++) {
    const s = Bun.nanoseconds()
    await app.fetch(new Request(url, { method }))
    samples[i] = (Bun.nanoseconds() - s) / 1000
  }
  const t1 = Bun.nanoseconds()
  const heapUsedDelta = process.memoryUsage().heapUsed - start
  const sorted = samples.slice().sort()
  const p50 = percentile(sorted, 0.5)
  const p95 = percentile(sorted, 0.95)
  const p99 = percentile(sorted, 0.99)
  const rps = opts.iterations / ((t1 - t0) / 1_000_000_000)
  const passed = p50 <= opts.targetP50 * 1.05 && p95 <= opts.targetP95 * 1.05
  return {
    path,
    method,
    iterations: opts.iterations,
    warmup: opts.warmup,
    p50_us: round(p50),
    p95_us: round(p95),
    p99_us: round(p99),
    rps: round(rps),
    heapUsedDeltaMb: round(heapUsedDelta / 1024 / 1024),
    targetP50Us: opts.targetP50,
    targetP95Us: opts.targetP95,
    passed,
  }
}
