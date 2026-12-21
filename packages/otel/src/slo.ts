/**
 * SLO histogram recorder + `.slo()` route builder sugar.
 *
 * `.slo({ p99: 200 })` attaches `{ slo: { p99: 200 } }` to `meta`; the
 * `otelPlugin` middleware uses it to produce a per-route histogram and
 * tags spans with `slo.target` / `slo.violation=true`.
 */

export interface SloTarget {
  readonly p50?: number
  readonly p95?: number
  readonly p99?: number
}

const MAX_SAMPLES = 10_000

/**
 * Fixed-capacity ring-buffer SLO recorder.
 * O(1) zero-allocation `record()` even after 10,000+ samples (no O(N) Array.shift()).
 */
export class SloRecorder {
  readonly #durations = new Float64Array(MAX_SAMPLES)
  readonly #routes: string[] = new Array<string>(MAX_SAMPLES)
  #head = 0
  #count = 0

  record(route: string, durationMs: number): void {
    const idx = this.#head
    this.#routes[idx] = route
    this.#durations[idx] = durationMs
    this.#head = idx + 1 === MAX_SAMPLES ? 0 : idx + 1
    if (this.#count < MAX_SAMPLES) this.#count++
  }

  percentile(route: string, p: number): number {
    const xs: number[] = []
    const count = this.#count
    const routes = this.#routes
    const durations = this.#durations
    for (let i = 0; i < count; i++) {
      if (routes[i] === route) xs.push(durations[i]!)
    }
    if (xs.length === 0) return 0
    xs.sort((a, b) => a - b)
    const idx = Math.min(xs.length - 1, Math.floor((xs.length * p) / 100))
    return xs[idx] ?? 0
  }

  snapshot(): Record<string, { p50: number; p95: number; p99: number; count: number }> {
    const byRoute = new Map<string, number[]>()
    const count = this.#count
    const routes = this.#routes
    const durations = this.#durations
    for (let i = 0; i < count; i++) {
      const r = routes[i]!
      let arr = byRoute.get(r)
      if (arr === undefined) {
        arr = []
        byRoute.set(r, arr)
      }
      arr.push(durations[i]!)
    }
    const out: Record<string, { p50: number; p95: number; p99: number; count: number }> = {}
    for (const [route, xs] of byRoute) {
      xs.sort((a, b) => a - b)
      const at = (p: number) => xs[Math.min(xs.length - 1, Math.floor((xs.length * p) / 100))] ?? 0
      out[route] = { p50: at(50), p95: at(95), p99: at(99), count: xs.length }
    }
    return out
  }
}
