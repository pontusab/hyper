/**
 * @hyper/rate-limit — token-bucket rate limiting.
 *
 * Pluggable store (default: synchronous in-memory). Default key extractor uses
 * the X-Forwarded-For / client IP; consumers can override (session id,
 * api key, etc.).
 *
 *   use(rateLimit({ window: "1m", limit: 60 }))
 *
 * Adds standard headers: `RateLimit-Limit`, `RateLimit-Remaining`,
 * `RateLimit-Reset`. Responds 429 with `Retry-After` on exhaustion.
 */

import {
  type HandlerReturn,
  HyperError,
  type HyperPlugin,
  type Middleware,
  coerce,
  isThenable,
} from "@hyper/core"

export interface RateLimitStore {
  take(key: string, limit: number, windowMs: number): RateLimitResult | Promise<RateLimitResult>
}

export interface RateLimitResult {
  readonly allowed: boolean
  readonly remaining: number
  readonly resetMs: number
}

class Bucket {
  count: number
  reset: number
  constructor(count: number, reset: number) {
    this.count = count
    this.reset = reset
  }
}

/**
 * Amortized expiry: visits two entries per call through a live `Map` iterator,
 * so abandoned keys are reclaimed without timers or full-map scans.
 */
function createSweeper<V>(
  map: Map<string, V>,
  isExpired: (value: V, now: number) => boolean,
): (now: number) => void {
  let cursor: MapIterator<[string, V]> | null = null
  return (now) => {
    for (let i = 0; i < 2; i++) {
      if (cursor === null) cursor = map.entries()
      const step = cursor.next()
      if (step.done) {
        cursor = null
        return
      }
      if (isExpired(step.value[1], now)) map.delete(step.value[0])
    }
  }
}

export function memoryLimiter(): RateLimitStore {
  const buckets = new Map<string, Bucket>()
  const sweep = createSweeper(buckets, (b, now) => b.reset <= now)
  return {
    take(key, limit, windowMs) {
      const now = Date.now()
      let b = buckets.get(key)
      if (b === undefined || b.reset <= now) {
        sweep(now)
        b = new Bucket(0, now + windowMs)
        buckets.set(key, b)
      }
      b.count += 1
      const allowed = b.count <= limit
      const remaining = allowed ? limit - b.count : 0
      return { allowed, remaining, resetMs: b.reset - now }
    },
  }
}

export interface RateLimitConfig {
  readonly store?: RateLimitStore
  readonly limit: number
  /** ms or short string ("1m", "10s", "1h"). */
  readonly window: number | string
  readonly key?: (req: Request) => string
}

function buildExhaustedResponse(limitStr: string, resetMs: number): Response {
  const retryAfter = Math.ceil(resetMs / 1000).toString()
  return new Response(
    JSON.stringify({ error: "rate_limit_exceeded", retryAfter: Number(retryAfter) }),
    {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": retryAfter,
        "ratelimit-limit": limitStr,
        "ratelimit-remaining": "0",
        "ratelimit-reset": retryAfter,
      },
    },
  )
}

function attachRateLimitHeaders(out: unknown, limitStr: string, r: RateLimitResult): Response {
  const res = out instanceof Response ? out : coerce(out as HandlerReturn)
  res.headers.set("ratelimit-limit", limitStr)
  res.headers.set("ratelimit-remaining", r.remaining.toString())
  res.headers.set("ratelimit-reset", Math.ceil(r.resetMs / 1000).toString())
  return res
}

export function rateLimit(config: RateLimitConfig): Middleware {
  const store = config.store ?? memoryLimiter()
  const windowMs = typeof config.window === "string" ? parseDuration(config.window) : config.window
  const keyFn = config.key ?? defaultKey
  const limit = config.limit
  const limitStr = limit.toString()

  return ({ req, next }) => {
    const key = keyFn(req)
    const taken = store.take(key, limit, windowMs)
    if (isThenable<RateLimitResult>(taken)) {
      return taken.then(async (r) => {
        if (!r.allowed) return buildExhaustedResponse(limitStr, r.resetMs)
        const out = await next()
        return attachRateLimitHeaders(out, limitStr, r)
      })
    }
    if (!taken.allowed) return buildExhaustedResponse(limitStr, taken.resetMs)
    const out = next()
    if (isThenable(out)) {
      return out.then((v) => attachRateLimitHeaders(v, limitStr, taken))
    }
    return attachRateLimitHeaders(out, limitStr, taken)
  }
}

function defaultKey(req: Request): string {
  const xff = req.headers.get("x-forwarded-for")
  if (xff !== null) {
    const comma = xff.indexOf(",")
    return (comma === -1 ? xff : xff.slice(0, comma)).trim()
  }
  return req.headers.get("x-real-ip") ?? "anonymous"
}

/**
 * Auto-rate-limit plugin for auth endpoints.
 *
 * Any route carrying `meta.authEndpoint === true` gets a default rate
 * limit applied without the author having to chain `.use(rateLimit(...))`
 * on every login/reset/verify handler. Route-level limits still win:
 * if the route declares its own rateLimit middleware, this plugin no-ops.
 */
export interface AuthRateLimitConfig {
  readonly limit?: number
  readonly window?: number | string
  readonly store?: RateLimitStore
  readonly key?: (req: Request) => string
}

const AUTH_STATE = new WeakMap<
  Request,
  { path: string; limit: number; remaining: number; resetMs: number }
>()

export function authRateLimit(config: AuthRateLimitConfig = {}): HyperPlugin {
  const limit = config.limit ?? 10
  const window = config.window ?? "1m"
  const windowMs = typeof window === "string" ? parseDuration(window) : window
  const store = config.store ?? memoryLimiter()
  const keyFn = config.key ?? defaultKey

  const limitStr = limit.toString()

  const applyAuthLimit = (req: Request, path: string, r: RateLimitResult): void => {
    AUTH_STATE.set(req, { path, limit, remaining: r.remaining, resetMs: r.resetMs })
    if (!r.allowed) {
      const retryAfter = Math.ceil(r.resetMs / 1000)
      throw new HyperError({
        status: 429,
        code: "rate_limit_exceeded",
        message: "Too many auth attempts. Back off and retry.",
        why: `More than ${limit} auth attempts in the current window.`,
        fix: `Wait ${retryAfter} seconds and retry. Consider adding CAPTCHA or progressive delays on the client.`,
        details: { retryAfter, limit },
      })
    }
  }

  return {
    name: "@hyper/rate-limit:auth",
    request: {
      before({ req, route }) {
        if (!route?.meta?.authEndpoint) return
        const key = `auth:${route.path}:${keyFn(req)}`
        const taken = store.take(key, limit, windowMs)
        if (isThenable<RateLimitResult>(taken)) {
          return taken.then((r) => applyAuthLimit(req, route.path, r))
        }
        applyAuthLimit(req, route.path, taken)
      },
      after({ req, res, route }) {
        if (!route?.meta?.authEndpoint) return
        const s = AUTH_STATE.get(req)
        if (!s) return
        AUTH_STATE.delete(req)
        const rh = res.headers
        rh.set("ratelimit-limit", limitStr)
        rh.set("ratelimit-remaining", s.remaining.toString())
        rh.set("ratelimit-reset", Math.ceil(s.resetMs / 1000).toString())
      },
    },
  }
}

function parseDuration(s: string): number {
  const m = /^(\d+)\s*(ms|s|m|h|d)$/.exec(s)
  if (!m) throw new Error(`rate-limit: invalid duration "${s}"`)
  const n = Number.parseInt(m[1]!, 10)
  switch (m[2]) {
    case "ms":
      return n
    case "s":
      return n * 1000
    case "m":
      return n * 60 * 1000
    case "h":
      return n * 60 * 60 * 1000
    case "d":
      return n * 24 * 60 * 60 * 1000
    default:
      throw new Error(`rate-limit: invalid unit "${m[2]}"`)
  }
}

/** @deprecated Use {@link authRateLimit}. */
export const authRateLimitPlugin: typeof authRateLimit = authRateLimit
