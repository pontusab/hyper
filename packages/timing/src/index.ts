/**
 * @hyper/timing — high-precision Server-Timing header plugin & middleware.
 *
 * Powered by `Bun.nanoseconds()` for sub-microsecond monotonic resolution.
 * Stays on Hyper's zero-Promise sync fast path for both plugin hooks and
 * route middleware.
 *
 * Usage:
 *   new Hyper()
 *     .use(timing())
 *     .get("/users", async ({ ctx }) => {
 *       const rows = await ctx.timing?.measure("db", () => fetchUsers(), "SQL")
 *       return ok(rows)
 *     })
 */

import {
  type HandlerReturn,
  type HyperPlugin,
  type Middleware,
  coerce,
  isThenable,
} from "@hyper/core"

export interface TimingConfig {
  /** Automatically append total request duration. Default: true. */
  readonly total?: boolean
  /** Metric token name for total duration. Default: "total". */
  readonly totalName?: string
  /** Optional description for total duration. Default: "Total". */
  readonly totalDescription?: string
  /** Decimal places for milliseconds (`dur=...`). Default: 2. */
  readonly precision?: number
  /** Enable/disable globally or per request. Default: true. */
  readonly enabled?: boolean | ((req: Request) => boolean)
  /** Emit `Timing-Allow-Origin` header (`true` → `"*"`, or explicit origin string). */
  readonly crossOrigin?: boolean | string
}

export interface ServerTiming {
  /** Start a named timer span. */
  start(name: string, description?: string): void
  /** End a named timer span and return elapsed milliseconds. */
  end(name: string): number
  /** Record an already-known duration in milliseconds. */
  set(name: string, durationMs: number, description?: string): void
  /** Measure a sync or async function and record its duration automatically. */
  measure<T>(name: string, fn: () => T, description?: string): T
  /** Serialize all recorded spans into an RFC `Server-Timing` header value. */
  toHeader(): string
}

declare module "@hyper/core" {
  interface AppContext {
    readonly timing?: ServerTiming
  }
}

const NS_PER_MS = 1_000_000

function sanitizeToken(name: string): string {
  // RFC 7230 token characters: keep alphanumeric + safe punctuation.
  let out = ""
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i)
    if (
      (c >= 48 && c <= 57) || // 0-9
      (c >= 65 && c <= 90) || // A-Z
      (c >= 97 && c <= 122) || // a-z
      c === 45 || // -
      c === 95 || // _
      c === 46 // .
    ) {
      out += name[i]
    }
  }
  return out || "metric"
}

function escapeDesc(desc: string): string {
  // Headers only carry ASCII safely; anything else would fail the request.
  return desc
    .replace(/[^\x20-\x7e]/g, "?")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
}

class TimingRecorder implements ServerTiming {
  readonly #names: string[] = []
  readonly #durations: number[] = []
  readonly #descs: (string | undefined)[] = []
  readonly #active = new Map<string, { readonly startNs: number; readonly desc?: string }>()
  readonly #precision: number
  readonly #startedNs: number

  constructor(precision: number) {
    this.#precision = precision
    this.#startedNs = Bun.nanoseconds()
  }

  get startedNs(): number {
    return this.#startedNs
  }

  start(name: string, description?: string): void {
    this.#active.set(name, {
      startNs: Bun.nanoseconds(),
      ...(description !== undefined && { desc: description }),
    })
  }

  end(name: string): number {
    const entry = this.#active.get(name)
    if (entry === undefined) return 0
    this.#active.delete(name)
    const durMs = (Bun.nanoseconds() - entry.startNs) / NS_PER_MS
    this.#names.push(name)
    this.#durations.push(durMs)
    this.#descs.push(entry.desc)
    return durMs
  }

  set(name: string, durationMs: number, description?: string): void {
    this.#names.push(name)
    this.#durations.push(durationMs)
    this.#descs.push(description)
  }

  measure<T>(name: string, fn: () => T, description?: string): T {
    const startNs = Bun.nanoseconds()
    const record = (): void => {
      this.#names.push(name)
      this.#durations.push((Bun.nanoseconds() - startNs) / NS_PER_MS)
      this.#descs.push(description)
    }
    try {
      const result = fn()
      if (isThenable(result)) {
        return result.then(
          (val) => {
            record()
            return val
          },
          (err) => {
            record()
            throw err
          },
        ) as T
      }
      record()
      return result
    } catch (err) {
      record()
      throw err
    }
  }

  toHeader(totalName?: string, totalDescription?: string): string {
    const p = this.#precision
    const parts: string[] = []
    for (let i = 0; i < this.#names.length; i++) {
      const tok = sanitizeToken(this.#names[i]!)
      const dur = this.#durations[i]!.toFixed(p)
      const desc = this.#descs[i]
      parts.push(desc ? `${tok};dur=${dur};desc="${escapeDesc(desc)}"` : `${tok};dur=${dur}`)
    }
    if (totalName !== undefined) {
      const totalMs = ((Bun.nanoseconds() - this.#startedNs) / NS_PER_MS).toFixed(p)
      const tok = sanitizeToken(totalName)
      parts.push(
        totalDescription
          ? `${tok};dur=${totalMs};desc="${escapeDesc(totalDescription)}"`
          : `${tok};dur=${totalMs}`,
      )
    }
    return parts.join(", ")
  }
}

function resolveCrossOrigin(crossOrigin: boolean | string | undefined): string | null {
  if (crossOrigin === true) return "*"
  if (typeof crossOrigin === "string" && crossOrigin.length > 0) return crossOrigin
  return null
}

/**
 * App-wide `HyperPlugin` that attaches `ctx.timing` and appends the
 * `Server-Timing` header on every matched response, including errors.
 */
export function timingPlugin(config: TimingConfig = {}): HyperPlugin {
  const includeTotal = config.total ?? true
  const totalName = includeTotal ? (config.totalName ?? "total") : undefined
  const totalDesc = includeTotal ? (config.totalDescription ?? "Total") : undefined
  const precision = config.precision ?? 2
  const enabledCfg = config.enabled ?? true
  const tao = resolveCrossOrigin(config.crossOrigin)

  if (enabledCfg === false) {
    return { name: "@hyper/timing" }
  }

  const isEnabled = typeof enabledCfg === "function" ? enabledCfg : null
  const recorders = new WeakMap<Request, TimingRecorder>()

  return {
    name: "@hyper/timing",
    request: {
      before({ req, ctx }) {
        if (isEnabled !== null && !isEnabled(req)) return
        const rec = new TimingRecorder(precision)
        recorders.set(req, rec)
        ;(ctx as { timing?: ServerTiming }).timing = rec
      },
      onResponse({ req, res }) {
        const rec = recorders.get(req)
        if (rec === undefined) return
        const headerVal = rec.toHeader(totalName, totalDesc)
        if (headerVal) res.headers.append("server-timing", headerVal)
        if (tao !== null && !res.headers.has("timing-allow-origin")) {
          res.headers.set("timing-allow-origin", tao)
        }
      },
    },
  }
}

/**
 * Route-level `Middleware` variant of Server-Timing.
 */
export function timing(config: TimingConfig = {}): Middleware {
  const includeTotal = config.total ?? true
  const totalName = includeTotal ? (config.totalName ?? "total") : undefined
  const totalDesc = includeTotal ? (config.totalDescription ?? "Total") : undefined
  const precision = config.precision ?? 2
  const enabledCfg = config.enabled ?? true
  const tao = resolveCrossOrigin(config.crossOrigin)

  if (enabledCfg === false) {
    return ({ next }) => next()
  }

  const isEnabled = typeof enabledCfg === "function" ? enabledCfg : null

  const finalize = (out: HandlerReturn, rec: TimingRecorder): Response => {
    const res = out instanceof Response ? out : coerce(out)
    const headerVal = rec.toHeader(totalName, totalDesc)
    if (headerVal) res.headers.append("server-timing", headerVal)
    if (tao !== null && !res.headers.has("timing-allow-origin")) {
      res.headers.set("timing-allow-origin", tao)
    }
    return res
  }

  return ({ req, ctx, next }) => {
    if (isEnabled !== null && !isEnabled(req)) return next()
    const rec = new TimingRecorder(precision)
    ;(ctx as { timing?: ServerTiming }).timing = rec
    const out = next()
    if (isThenable<HandlerReturn>(out)) {
      return out.then((v) => finalize(v, rec))
    }
    return finalize(out, rec)
  }
}
