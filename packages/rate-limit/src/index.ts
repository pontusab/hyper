/**
 * @hyper/rate-limit — token-bucket rate limiting.
 *
 * Pluggable store (default: synchronous in-memory). Callers are told apart by socket
 * address. Behind a proxy, set `trustedProxies` or `trustedHeader`; to limit by user or
 * API key instead, pass `key`.
 *
 *   use(rateLimit({ window: "1m", limit: 60 }))
 *
 * Adds standard headers: `RateLimit-Limit`, `RateLimit-Remaining`,
 * `RateLimit-Reset`. Responds 429 with `Retry-After` on exhaustion.
 */

import {
  type AppContext,
  type ClientIpOptions,
  type HandlerReturn,
  HyperError,
  type HyperPlugin,
  type Middleware,
  clientIp,
  coerce,
  isThenable,
  tagMiddleware,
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

export interface MemoryLimiterOptions {
  /** Maximum tracked keys before oldest entries are evicted. Default: 100_000. */
  readonly maxEntries?: number
}

export function memoryLimiter(opts: MemoryLimiterOptions = {}): RateLimitStore {
  const maxEntries = opts.maxEntries ?? 100_000
  const buckets = new Map<string, Bucket>()
  const sweep = createSweeper(buckets, (b, now) => b.reset <= now)
  return {
    take(key, limit, windowMs) {
      const now = Date.now()
      let b = buckets.get(key)
      if (b === undefined || b.reset <= now) {
        if (b !== undefined) buckets.delete(key)
        sweep(now)
        while (buckets.size >= maxEntries) {
          const oldestKey = buckets.keys().next().value
          if (oldestKey === undefined) break
          buckets.delete(oldestKey)
        }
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

export interface RateLimitConfig extends ClientIpOptions {
  readonly store?: RateLimitStore
  readonly limit: number
  /** ms or short string ("1m", "10s", "1h"). */
  readonly window: number | string
  /** Who to count. Runs after earlier middleware, so `ctx.user` is available here. */
  readonly key?: (req: Request, ctx: AppContext) => string
}

function buildExhaustedResponse(limitStr: string, resetMs: number): Response {
  const retryAfter = Math.max(1, Math.ceil(resetMs / 1000)).toString()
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

function setHeadersSafe(res: Response, entries: readonly (readonly [string, string])[]): Response {
  try {
    for (let i = 0; i < entries.length; i++) {
      const [k, v] = entries[i]!
      res.headers.set(k, v)
    }
    return res
  } catch {
    const headers = new Headers(res.headers)
    for (let i = 0; i < entries.length; i++) {
      const [k, v] = entries[i]!
      headers.set(k, v)
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }
}

function attachRateLimitHeaders(out: unknown, limitStr: string, r: RateLimitResult): Response {
  const res = out instanceof Response ? out : coerce(out as HandlerReturn)
  return setHeadersSafe(res, [
    ["ratelimit-limit", limitStr],
    ["ratelimit-remaining", r.remaining.toString()],
    ["ratelimit-reset", Math.max(0, Math.ceil(r.resetMs / 1000)).toString()],
  ])
}

export function rateLimit(config: RateLimitConfig): Middleware {
  const store = config.store ?? memoryLimiter()
  const windowMs = typeof config.window === "string" ? parseDuration(config.window) : config.window
  const keyFn = config.key ?? ipKey(config)
  const limit = config.limit
  const limitStr = limit.toString()

  const mw: Middleware = ({ ctx, req, next }) => {
    const key = keyFn(req, ctx)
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

  return tagMiddleware(mw, "@hyper/rate-limit")
}

let warned = false

function ipKey(opts: ClientIpOptions): (req: Request) => string {
  return (req) => {
    const ip = clientIp(req, opts)
    if (ip !== null) return ipBucket(ip)
    if (!warned) {
      warned = true
      console.warn(
        "@hyper/rate-limit: can't see the caller's IP, so every caller shares one limit. " +
          "Pass the server along (`fetch: (req, server) => app.fetch(req, server)`) or set `key`.",
      )
    }
    return "unknown"
  }
}

/**
 * One IPv6 customer usually controls a whole /64, so count it as a single caller.
 * IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d` or `::ffff:hhhh:hhhh`) are unwrapped
 * to IPv4 so dual-stack servers don't collapse every IPv4 client into one bucket.
 */
function ipBucket(ip: string): string {
  if (!ip.includes(":")) return ip
  let s = ip.trim().toLowerCase()
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1)
  const zone = s.indexOf("%")
  if (zone !== -1) s = s.slice(0, zone)
  if (s.startsWith("::ffff:")) {
    const tail = s.slice(7)
    if (tail.includes(".")) return tail
    const hexParts = tail.split(":")
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0]!, 16)
      const lo = Number.parseInt(hexParts[1]!, 16)
      if (
        Number.isInteger(hi) &&
        Number.isInteger(lo) &&
        hi >= 0 &&
        hi <= 0xffff &&
        lo >= 0 &&
        lo <= 0xffff
      ) {
        return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`
      }
    }
  }
  const [head = "", tail] = s.split("::")
  const left = head === "" ? [] : head.split(":")
  const right = tail ? tail.split(":") : []
  const zeros = new Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0")
  const prefix = [...left, ...zeros, ...right].slice(0, 4).map((g) => {
    const n = Number.parseInt(g, 16)
    return Number.isNaN(n) ? g : n.toString(16)
  })
  return `${prefix.join(":")}::/64`
}

/**
 * Auto-rate-limit plugin for auth endpoints.
 *
 * Any route carrying `meta.authEndpoint === true` gets a default rate
 * limit applied without the author having to chain `.use(rateLimit(...))`
 * on every login/reset/verify handler. A route's own `rateLimit()` applies as well,
 * so the stricter of the two wins.
 */
export interface AuthRateLimitConfig extends ClientIpOptions {
  readonly limit?: number
  readonly window?: number | string
  readonly store?: RateLimitStore
  /**
   * Who to count. Runs before all middleware, so `ctx` has plugin and `.derive()` values
   * but not `ctx.user` from `authJwt()`.
   */
  readonly key?: (req: Request, ctx: AppContext) => string
}

export function authRateLimit(config: AuthRateLimitConfig = {}): HyperPlugin {
  const limit = config.limit ?? 10
  const window = config.window ?? "1m"
  const windowMs = typeof window === "string" ? parseDuration(window) : window
  const store = config.store ?? memoryLimiter()
  const keyFn = config.key ?? ipKey(config)
  const authState = new WeakMap<Request, { allowed: boolean; remaining: number; resetMs: number }>()

  const limitStr = limit.toString()

  const applyAuthLimit = (req: Request, r: RateLimitResult): void => {
    authState.set(req, { allowed: r.allowed, remaining: r.remaining, resetMs: r.resetMs })
    if (!r.allowed) {
      const retryAfter = Math.max(1, Math.ceil(r.resetMs / 1000))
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
      before({ ctx, req, route }) {
        if (!route?.meta?.authEndpoint) return
        const key = `auth:${route.path}:${keyFn(req, ctx)}`
        const taken = store.take(key, limit, windowMs)
        if (isThenable<RateLimitResult>(taken)) {
          return taken.then((r) => applyAuthLimit(req, r))
        }
        applyAuthLimit(req, taken)
      },
      onResponse({ req, res }) {
        const s = authState.get(req)
        if (!s) return
        authState.delete(req)
        const retryAfter = Math.max(1, Math.ceil(s.resetMs / 1000)).toString()
        const reset = Math.max(0, Math.ceil(s.resetMs / 1000)).toString()
        try {
          res.headers.set("ratelimit-limit", limitStr)
          res.headers.set("ratelimit-remaining", s.remaining.toString())
          res.headers.set("ratelimit-reset", s.allowed ? reset : retryAfter)
          if (!s.allowed) res.headers.set("retry-after", retryAfter)
        } catch {
          // Immutable response headers (e.g. Response.redirect) cannot be mutated in onResponse.
        }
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
