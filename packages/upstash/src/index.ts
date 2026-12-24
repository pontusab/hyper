/**
 * @hyper/upstash — Upstash QStash signed job endpoints and Redis stores for Hyper.
 *
 *   // Signed QStash job receiver
 *   app.use(qstash({
 *     path: "/jobs/email",
 *     origin: "https://api.example.com",
 *     currentSigningKey: env.QSTASH_CURRENT_SIGNING_KEY,
 *     nextSigningKey: env.QSTASH_NEXT_SIGNING_KEY,
 *     async handle({ body }) { ... },
 *   }))
 *
 *   // Distributed Redis stores for @hyper/rate-limit, @hyper/cache, @hyper/idempotency
 *   app.use(rateLimit({ limit: 60, window: "1m", store: upstashRateLimitStore(ratelimit) }))
 */

import { Hyper, HyperError, type RequestArgs, readBytesBody } from "@hyper/core"
import { Receiver } from "@upstash/qstash"

const MIN_KEY_LENGTH = 16
const DEFAULT_MAX_BYTES = 1024 * 1024

export interface QStashJobArgs<T = unknown> extends RequestArgs {
  /** Parsed JSON body (or raw UTF-8 string when the payload isn't JSON). */
  readonly body: T
  /** Exact UTF-8 raw body that was verified against `Upstash-Signature`. */
  readonly rawBody: string
  /** `Upstash-Message-Id` header, stable across retries for idempotency. */
  readonly messageId: string | null
  /** Number of retries reported in `Upstash-Retried` (`0` on first delivery). */
  readonly retried: number
}

export interface QStashConfig<T = unknown> {
  /** Route path mounted as `POST`. */
  readonly path: string
  /**
   * Public origin QStash publishes to, e.g. `"https://api.example.com"`.
   * Required so signature verification checks the `sub` URL claim and rejects signatures
   * minted for a different endpoint. Never derived from untrusted `Host` headers.
   */
  readonly origin: string
  /** `QSTASH_CURRENT_SIGNING_KEY` from the Upstash Console. */
  readonly currentSigningKey: string
  /** `QSTASH_NEXT_SIGNING_KEY` from the Upstash Console, used during key rotation. */
  readonly nextSigningKey?: string
  /** Clock skew tolerance in seconds. Default: 0 (QStash SDK default). */
  readonly clockTolerance?: number
  /**
   * Explicitly enable local QStash dev-server keys. Defaults to `false` so a stray
   * `QSTASH_DEV=1` environment variable can never bypass production signature checks.
   */
  readonly devMode?: boolean
  /** Maximum payload size in bytes read before signature verification. Default: 1 MiB. */
  readonly maxBytes?: number
  /** Custom Receiver instance (primarily for testing). */
  readonly receiver?: Pick<Receiver, "verify">
  /** Runs only after the QStash signature and URL claim are verified. */
  readonly handle: (args: QStashJobArgs<T>) => unknown
}

/**
 * Mount a signed `POST` endpoint for Upstash QStash deliveries.
 * Verifies `Upstash-Signature` over the exact bytes and public URL before running `handle`.
 */
export function qstash<T = unknown>(config: QStashConfig<T>): Hyper {
  const {
    path,
    origin,
    currentSigningKey,
    nextSigningKey,
    clockTolerance,
    devMode = false,
    maxBytes = DEFAULT_MAX_BYTES,
    handle,
  } = config

  if (!path.startsWith("/")) {
    throw new TypeError(`qstash: \`path\` must start with "/" (got "${path}").`)
  }
  let parsedOrigin: URL
  try {
    parsedOrigin = new URL(origin)
  } catch {
    throw new TypeError(
      `qstash: \`origin\` must be a valid URL such as "https://api.example.com" (got "${origin}").`,
    )
  }
  const isLocalOrigin =
    parsedOrigin.hostname === "localhost" ||
    parsedOrigin.hostname === "127.0.0.1" ||
    parsedOrigin.hostname === "[::1]"
  if (
    parsedOrigin.protocol !== "https:" &&
    !(parsedOrigin.protocol === "http:" && (isLocalOrigin || devMode))
  ) {
    throw new TypeError(
      `qstash: \`origin\` must use https (got "${origin}"). Why: QStash signs the public HTTPS URL; plain HTTP exposes deliveries in transit. Fix: use an "https://" origin (or localhost / \`devMode: true\` for local development).`,
    )
  }
  if (
    !config.receiver &&
    (typeof currentSigningKey !== "string" || currentSigningKey.length < MIN_KEY_LENGTH)
  ) {
    throw new TypeError(
      "qstash: `currentSigningKey` is missing or too short. Why: anyone could forge jobs. " +
        "Fix: set `QSTASH_CURRENT_SIGNING_KEY` from the Upstash Console.",
    )
  }
  if (
    !config.receiver &&
    nextSigningKey !== undefined &&
    (typeof nextSigningKey !== "string" || nextSigningKey.length < MIN_KEY_LENGTH)
  ) {
    throw new TypeError(
      "qstash: `nextSigningKey` is empty or too short. Why: a weak or empty fallback key lets anyone forge jobs. " +
        "Fix: set `QSTASH_NEXT_SIGNING_KEY` from the Upstash Console, or omit `nextSigningKey`.",
    )
  }

  const receiver =
    config.receiver ??
    new Receiver({
      currentSigningKey,
      ...(nextSigningKey !== undefined && { nextSigningKey }),
      devMode,
    })

  return new Hyper().post(
    path,
    { meta: { internal: true }, rawBody: true, bodyLimitBytes: maxBytes },
    async ({ req, ctx }) => {
      const signature = req.headers.get("upstash-signature")
      if (!signature) {
        throw new HyperError({
          status: 401,
          code: "invalid_qstash_signature",
          message: "Missing Upstash-Signature header.",
        })
      }

      const rawBytes = await readBytesBody(req, { maxBytes })
      const rawBody = new TextDecoder().decode(rawBytes)
      const reqUrl = new URL(req.url)
      const expectedUrl = `${parsedOrigin.origin}${reqUrl.pathname}${reqUrl.search}`

      const upstashRegion = req.headers.get("upstash-region") ?? undefined

      try {
        const valid = await receiver.verify({
          signature,
          body: rawBody,
          url: expectedUrl,
          ...(clockTolerance !== undefined && { clockTolerance }),
          ...(upstashRegion !== undefined && { upstashRegion }),
        })
        if (!valid) throw new Error("Signature verification returned false")
      } catch (cause) {
        throw new HyperError({
          status: 401,
          code: "invalid_qstash_signature",
          message: "The QStash signature isn't valid.",
          cause,
        })
      }

      let body: unknown = rawBody
      if (rawBody.length > 0) {
        try {
          body = JSON.parse(rawBody)
        } catch {
          // Non-JSON payloads stay as UTF-8 strings.
        }
      }

      const retriedRaw = req.headers.get("upstash-retried")
      const retried = retriedRaw ? Math.max(0, Number.parseInt(retriedRaw, 10) || 0) : 0

      const result = await handle({
        req,
        ctx,
        body: body as T,
        rawBody,
        messageId: req.headers.get("upstash-message-id"),
        retried,
      })

      return result === undefined ? { ok: true } : result
    },
  )
}

/* -------------------------------------------------------------------------- */
/* Structural store adapters for @hyper/rate-limit, @hyper/cache, idempotency */
/* -------------------------------------------------------------------------- */

/** Subset of `@upstash/ratelimit`'s `Ratelimit` used by `upstashRateLimitStore()`. */
export interface UpstashRatelimitLike {
  limit(identifier: string): Promise<{
    readonly success: boolean
    readonly remaining: number
    readonly reset: number
    readonly pending?: Promise<unknown>
  }>
}

/** Result returned by `upstashRateLimitStore().take()`, matching `@hyper/rate-limit`'s `RateLimitStore`. */
export interface UpstashRateLimitStore {
  take(
    key: string,
    limit?: number,
    windowMs?: number,
  ): Promise<{ readonly allowed: boolean; readonly remaining: number; readonly resetMs: number }>
}

/**
 * Use an `@upstash/ratelimit` instance as a `store` for `@hyper/rate-limit`.
 * Note: the window and limit are governed by the `Ratelimit` instance's limiter config.
 */
export function upstashRateLimitStore(ratelimit: UpstashRatelimitLike): UpstashRateLimitStore {
  return {
    async take(key: string) {
      const res = await ratelimit.limit(key)
      // Background analytics submissions shouldn't trigger unhandled rejections in Bun.
      res.pending?.catch(() => {})
      return {
        allowed: res.success,
        remaining: Math.max(0, res.remaining),
        resetMs: Math.max(0, res.reset - Date.now()),
      }
    },
  }
}

/** Subset of `@upstash/redis`'s `Redis` used by cache & idempotency stores. */
export interface UpstashRedisLike {
  get<T = unknown>(key: string): Promise<T | null>
  set(key: string, value: unknown, opts?: { px?: number; nx?: true }): Promise<unknown>
  del(...keys: string[]): Promise<number>
  pexpire(key: string, milliseconds: number): Promise<number>
}

export interface UpstashStoreOptions {
  /** Key prefix in Redis. Default: `"hyper:cache:"` or `"hyper:idem:"`. */
  readonly prefix?: string
}

/** Cache entry shape matching `@hyper/cache`'s `CacheEntry`. */
export interface UpstashCacheEntry {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: Uint8Array<ArrayBuffer>
  readonly etag: string
  readonly createdAt: number
}

/** Distributed cache store matching `@hyper/cache`'s `CacheStore`. */
export interface UpstashCacheStore {
  get(key: string): Promise<UpstashCacheEntry | undefined>
  set(key: string, value: UpstashCacheEntry, ttlMs?: number): Promise<void>
}

interface SerializedCacheEntry {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: string
  readonly etag: string
  readonly createdAt: number
}

/** Use an `@upstash/redis` client as a distributed `store` for `@hyper/cache`. */
export function upstashCacheStore(
  redis: UpstashRedisLike,
  opts: UpstashStoreOptions = {},
): UpstashCacheStore {
  const prefix = opts.prefix ?? "hyper:cache:"

  return {
    async get(key: string): Promise<UpstashCacheEntry | undefined> {
      const raw = await redis.get<SerializedCacheEntry | string>(`${prefix}${key}`)
      if (raw === null || raw === undefined) return undefined
      const parsed: SerializedCacheEntry =
        typeof raw === "string" ? (JSON.parse(raw) as SerializedCacheEntry) : raw
      const bytes = Buffer.from(parsed.body, "base64")
      const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength))
      copy.set(bytes)
      return {
        status: parsed.status,
        headers: parsed.headers,
        body: copy,
        etag: parsed.etag,
        createdAt: parsed.createdAt,
      }
    },
    async set(key: string, value: UpstashCacheEntry, ttlMs?: number): Promise<void> {
      const payload: SerializedCacheEntry = {
        status: value.status,
        headers: value.headers,
        body: Buffer.from(value.body).toString("base64"),
        etag: value.etag,
        createdAt: value.createdAt,
      }
      const px = ttlMs !== undefined && ttlMs > 0 ? Math.ceil(ttlMs) : undefined
      await redis.set(`${prefix}${key}`, JSON.stringify(payload), px ? { px } : undefined)
    },
  }
}

/** Cached response shape matching `@hyper/idempotency`'s `CachedResponse`. */
export interface UpstashCachedResponse {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: string
  readonly createdAt: number
  readonly fingerprint?: string
}

/** Distributed idempotency store matching `@hyper/idempotency`'s `IdempotencyStore`. */
export interface UpstashIdempotencyStore {
  get(key: string): Promise<UpstashCachedResponse | undefined>
  set(key: string, value: UpstashCachedResponse, ttlMs: number): Promise<void>
  lock(key: string, ttlMs: number): Promise<boolean>
  unlock(key: string): Promise<void>
  renew(key: string, ttlMs: number): Promise<void>
}

/** Use an `@upstash/redis` client as a distributed `store` for `@hyper/idempotency`. */
export function upstashIdempotencyStore(
  redis: UpstashRedisLike,
  opts: UpstashStoreOptions = {},
): UpstashIdempotencyStore {
  const prefix = opts.prefix ?? "hyper:idem:"
  const dataKey = (key: string) => `${prefix}res:${key}`
  const lockKey = (key: string) => `${prefix}lock:${key}`

  return {
    async get(key: string): Promise<UpstashCachedResponse | undefined> {
      const raw = await redis.get<unknown>(dataKey(key))
      if (raw === null || raw === undefined) return undefined
      return (typeof raw === "string" ? JSON.parse(raw) : raw) as UpstashCachedResponse
    },
    async set(key: string, value: UpstashCachedResponse, ttlMs: number): Promise<void> {
      await redis.set(dataKey(key), JSON.stringify(value), { px: Math.max(1, Math.ceil(ttlMs)) })
    },
    async lock(key: string, ttlMs: number): Promise<boolean> {
      const res = await redis.set(lockKey(key), "1", {
        nx: true,
        px: Math.max(1, Math.ceil(ttlMs)),
      })
      return res === "OK"
    },
    async unlock(key: string): Promise<void> {
      await redis.del(lockKey(key))
    },
    async renew(key: string, ttlMs: number): Promise<void> {
      await redis.pexpire(lockKey(key), Math.max(1, Math.ceil(ttlMs)))
    },
  }
}
