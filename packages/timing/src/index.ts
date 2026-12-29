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
  tagMiddleware,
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

const nowNs: () => number =
  typeof Bun !== "undefined" ? Bun.nanoseconds : () => performance.now() * 1_000_000

class TimingRecorder implements ServerTiming {
  readonly #names: string[] = []
  readonly #durations: number[] = []
  readonly #descs: (string | undefined)[] = []
  readonly #active = new Map<string, { readonly startNs: number; readonly desc?: string }>()
  readonly #precision: number
  readonly #startedNs: number

  constructor(precision: number) {
    this.#precision = precision
    this.#startedNs = nowNs()
  }

  start(name: string, description?: string): void {
    this.#active.set(name, {
      startNs: nowNs(),
      ...(description !== undefined && { desc: description }),
    })
  }

  end(name: string): number {
    const entry = this.#active.get(name)
    if (entry === undefined) return 0
    this.#active.delete(name)
    const durMs = (nowNs() - entry.startNs) / NS_PER_MS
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
    const startNs = nowNs()
    const record = (): void => {
      this.#names.push(name)
      this.#durations.push((nowNs() - startNs) / NS_PER_MS)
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
      const totalMs = ((nowNs() - this.#startedNs) / NS_PER_MS).toFixed(p)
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

interface ResolvedTimingConfig {
  readonly totalName: string | undefined
  readonly totalDesc: string | undefined
  readonly precision: number
  readonly enabled: boolean
  readonly isEnabled: ((req: Request) => boolean) | null
  readonly tao: string | null
}

function resolveTimingConfig(config: TimingConfig): ResolvedTimingConfig {
  const includeTotal = config.total ?? true
  const enabledCfg = config.enabled ?? true
  return {
    totalName: includeTotal ? (config.totalName ?? "total") : undefined,
    totalDesc: includeTotal ? (config.totalDescription ?? "Total") : undefined,
    precision: config.precision ?? 2,
    enabled: enabledCfg !== false,
    isEnabled: typeof enabledCfg === "function" ? enabledCfg : null,
    tao: resolveCrossOrigin(config.crossOrigin),
  }
}

function appendTimingHeaders(
  res: Response,
  rec: TimingRecorder,
  cfg: ResolvedTimingConfig,
): Response {
  const headerVal = rec.toHeader(cfg.totalName, cfg.totalDesc)
  if (!headerVal && cfg.tao === null) return res
  try {
    if (headerVal) res.headers.append("server-timing", headerVal)
    if (cfg.tao !== null && !res.headers.has("timing-allow-origin")) {
      res.headers.set("timing-allow-origin", cfg.tao)
    }
    return res
  } catch {
    const headers = new Headers(res.headers)
    if (headerVal) headers.append("server-timing", headerVal)
    if (cfg.tao !== null && !headers.has("timing-allow-origin")) {
      headers.set("timing-allow-origin", cfg.tao)
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }
}

/**
 * App-wide `HyperPlugin` that attaches `ctx.timing` and appends the
 * `Server-Timing` header on every matched response, including errors.
 */
export function timingPlugin(config: TimingConfig = {}): HyperPlugin {
  const cfg = resolveTimingConfig(config)
  if (!cfg.enabled) {
    return { name: "@hyper/timing" }
  }

  const recorders = new WeakMap<Request, TimingRecorder>()

  return {
    name: "@hyper/timing",
    request: {
      before({ req, ctx }) {
        if (cfg.isEnabled !== null && !cfg.isEnabled(req)) return
        const rec = new TimingRecorder(cfg.precision)
        recorders.set(req, rec)
        ;(ctx as { timing?: ServerTiming }).timing = rec
      },
      onResponse({ req, res }) {
        const rec = recorders.get(req)
        if (rec === undefined) return
        appendTimingHeaders(res, rec, cfg)
      },
    },
  }
}

/**
 * Route-level `Middleware` variant of Server-Timing.
 */
export function timing(config: TimingConfig = {}): Middleware {
  const cfg = resolveTimingConfig(config)
  if (!cfg.enabled) {
    return tagMiddleware(({ next }) => next(), "@hyper/timing")
  }

  const finalize = (out: HandlerReturn, rec: TimingRecorder): Response => {
    const res = out instanceof Response ? out : coerce(out)
    return appendTimingHeaders(res, rec, cfg)
  }

  const mw: Middleware = ({ req, ctx, next }) => {
    if (cfg.isEnabled !== null && !cfg.isEnabled(req)) return next()
    const rec = new TimingRecorder(cfg.precision)
    ;(ctx as { timing?: ServerTiming }).timing = rec
    const out = next()
    if (isThenable<HandlerReturn>(out)) {
      return out.then((v) => finalize(v, rec))
    }
    return finalize(out, rec)
  }

  return tagMiddleware(mw, "@hyper/timing")
}
