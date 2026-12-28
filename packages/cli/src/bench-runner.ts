/**
 * Shared in-process micro-benchmark runner used by `hyper bench` and `hyper optimize --bench`.
 *
 * Supports static routes directly and parameterized/body-bearing routes automatically
 * when `route.meta.examples` supplies a sample input.
 */

import type { HyperApp, Route } from "@hyper/core"

export interface BenchReport {
  readonly path: string
  readonly routePath?: string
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
  readonly source?: "direct" | "example"
}

export interface BenchOptions {
  readonly iterations: number
  readonly warmup: number
  readonly targetP50: number
  readonly targetP95: number
  readonly headers?: Readonly<Record<string, string>>
  readonly bodyText?: string
  readonly routePath?: string
  readonly source?: "direct" | "example"
}

export interface ResolvedBenchRequest {
  readonly path: string
  readonly routePath: string
  readonly method: string
  readonly headers?: Readonly<Record<string, string>>
  readonly bodyText?: string
  readonly source: "direct" | "example"
}

function percentile(sorted: Float64Array, p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor(p * sorted.length))
  return sorted[idx] ?? 0
}

function round(n: number): number {
  return Math.round(n * 100) / 100
}

/**
 * Resolve a runnable request for `route`, substituting `meta.examples[0].input`
 * when the route has `:param` segments or requires a request body.
 * Returns `null` when the route cannot be safely exercised without synthetic input.
 */
export function resolveBenchRequest(route: Route): ResolvedBenchRequest | null {
  const needsParams = route.path.includes(":") || route.path.includes("*")
  const needsBody = route.method === "POST" || route.method === "PUT" || route.method === "PATCH"
  const ex = route.meta.examples?.[0]?.input

  if (!needsParams && !needsBody && !route.query && !route.headers) {
    return {
      path: route.path,
      routePath: route.path,
      method: route.method,
      source: "direct",
    }
  }

  if (!ex) return null

  let resolvedPath = route.path
  if (needsParams) {
    if (resolvedPath.includes("*")) return null
    const params = ex.params
    if (!params) return null
    let missing = false
    resolvedPath = resolvedPath.replace(/:([A-Za-z_]\w*)/g, (_full, key: string) => {
      const val = params[key]
      if (val === undefined || val === null) {
        missing = true
        return ""
      }
      return encodeURIComponent(String(val))
    })
    if (missing) return null
  }

  if (ex.query && Object.keys(ex.query).length > 0) {
    const sp = new URLSearchParams()
    for (const [k, v] of Object.entries(ex.query)) {
      if (Array.isArray(v)) {
        for (const item of v) sp.append(k, String(item))
      } else if (v !== undefined && v !== null) {
        sp.set(k, String(v))
      }
    }
    const qs = sp.toString()
    if (qs.length > 0) resolvedPath = `${resolvedPath}?${qs}`
  }

  const headers: Record<string, string> = {}
  if (ex.headers) {
    for (const [k, v] of Object.entries(ex.headers)) {
      if (v !== undefined && v !== null) headers[k] = String(v)
    }
  }

  let bodyText: string | undefined
  if (ex.body !== undefined) {
    bodyText = typeof ex.body === "string" ? ex.body : JSON.stringify(ex.body)
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json"
    }
  } else if (needsBody && route.body) {
    return null
  }

  return {
    path: resolvedPath,
    routePath: route.path,
    method: route.method,
    ...(Object.keys(headers).length > 0 && { headers }),
    ...(bodyText !== undefined && { bodyText }),
    source: "example",
  }
}

export async function benchOne(
  app: HyperApp,
  path: string,
  method: string,
  opts: BenchOptions,
): Promise<BenchReport> {
  const url = `http://local${path}`
  const makeRequest = (): Request =>
    new Request(url, {
      method,
      ...(opts.headers !== undefined && { headers: opts.headers }),
      ...(opts.bodyText !== undefined && { body: opts.bodyText }),
    })

  for (let i = 0; i < opts.warmup; i++) await app.fetch(makeRequest())

  const samples = new Float64Array(opts.iterations)
  const start = process.memoryUsage().heapUsed
  const t0 = Bun.nanoseconds()
  for (let i = 0; i < opts.iterations; i++) {
    const s = Bun.nanoseconds()
    await app.fetch(makeRequest())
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
    ...(opts.routePath !== undefined && { routePath: opts.routePath }),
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
    ...(opts.source !== undefined && { source: opts.source }),
  }
}
