/**
 * @hyper/cache — stale-while-revalidate + ETag + stampede protection.
 *
 * Keyed by method + URL. Only caches GET/HEAD, and only for callers it can't identify:
 * a request carrying credentials skips the cache unless you set `key`. Responses that set
 * a cookie, vary by request header, or are marked `private`/`no-store` are never stored.
 *
 *   fresh (age <= maxAge):       serve from cache (no revalidation)
 *   stale (age <= maxAge+swr):   serve stale + kick off background refresh
 *   dead (older than stale):     synchronous refresh, single-flight locked
 *
 * ETag:
 *   - We auto-generate a weak ETag from the response body (xxhash3 if
 *     available, SHA-1 fallback).
 *   - If `If-None-Match` matches, we return 304.
 */

import {
  type AppContext,
  type HandlerReturn,
  type Middleware,
  coerce,
  isThenable,
  tagMiddleware,
  xxh3,
} from "@hyper/core"

export interface CacheEntry {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: Uint8Array<ArrayBuffer>
  readonly etag: string
  readonly createdAt: number
}

export interface CacheStore {
  get(key: string): CacheEntry | undefined | Promise<CacheEntry | undefined>
  /** After `ttlMs` the entry is no longer used, so a store may drop it. */
  set(key: string, value: CacheEntry, ttlMs?: number): void | Promise<void>
}

export interface MemoryCacheOptions {
  /** Max entries; least recently used evicted first. Default: 10_000. */
  readonly maxEntries?: number
  /** Approximate byte budget (keys + headers + bodies). Default: 64 MiB. */
  readonly maxBytes?: number
}

/** Rough per-entry bookkeeping cost (map slot, entry object, headers object). */
const ENTRY_OVERHEAD_BYTES = 256

/**
 * In-memory LRU cache. Keys include the full URL, so an unbounded map would let
 * any client exhaust memory by varying the query string.
 */
export function memoryCache(opts: MemoryCacheOptions = {}): CacheStore {
  const maxEntries = opts.maxEntries ?? 10_000
  const maxBytes = opts.maxBytes ?? 64 * 1024 * 1024
  const map = new Map<string, CacheEntry>()
  let bytes = 0
  // Kept across evictions: everything behind it was evicted or moved to the tail,
  // so it always points at the oldest entry without rescanning deleted slots.
  let oldest: MapIterator<[string, CacheEntry]> | null = null

  const remove = (k: string, v: CacheEntry): void => {
    map.delete(k)
    bytes -= entryBytes(k, v)
  }

  return {
    get(k) {
      const v = map.get(k)
      if (v === undefined) return undefined
      // Re-insert so `Map` iteration order doubles as recency order.
      map.delete(k)
      map.set(k, v)
      return v
    },
    set(k, v) {
      const prev = map.get(k)
      if (prev !== undefined) remove(k, prev)
      const size = entryBytes(k, v)
      // An entry over the whole budget would evict everything and still not fit.
      if (size > maxBytes) return
      map.set(k, v)
      bytes += size
      while (map.size > maxEntries || bytes > maxBytes) {
        if (oldest === null) oldest = map.entries()
        const step = oldest.next()
        if (step.done) oldest = null
        else remove(step.value[0], step.value[1])
      }
    },
  }
}

function entryBytes(key: string, v: CacheEntry): number {
  let n = ENTRY_OVERHEAD_BYTES + key.length + v.etag.length + v.body.byteLength
  for (const k in v.headers) n += k.length + v.headers[k]!.length
  return n
}

export interface CacheConfig {
  readonly store?: CacheStore
  /** Seconds. */
  readonly maxAge: number
  /** Seconds of stale grace for SWR. */
  readonly staleWhileRevalidate?: number
  readonly methods?: readonly string[]
  /** Maximum response body bytes to buffer and cache. Default: 5 MiB. */
  readonly maxEntryBytes?: number
  /**
   * What the response depends on besides the URL, such as a user or tenant id. Required to
   * cache for signed-in callers, who skip the cache by default. Return `null` to skip it.
   */
  readonly key?: (args: { req: Request; ctx: AppContext }) => string | null
}

const DEFAULT_MAX_ENTRY_BYTES = 5 * 1024 * 1024

type Next = () => Promise<HandlerReturn> | HandlerReturn

/** `entry` when the response may be shared, `response` when only this caller may have it. */
type Fetched =
  | { readonly entry: CacheEntry; readonly response?: undefined }
  | { readonly entry?: undefined; readonly response: Response }

const CREDENTIAL_HEADERS = ["authorization", "cookie", "x-api-key"]
const IDENTITY_CTX = ["user", "session", "apiKey", "basicUser"]

function anonymousOnly({ req, ctx }: { req: Request; ctx: AppContext }): string | null {
  for (const name of CREDENTIAL_HEADERS) if (req.headers.has(name)) return null
  const identity = ctx as unknown as Record<string, unknown>
  for (const name of IDENTITY_CTX) if (identity[name] !== undefined) return null
  return ""
}

export function cache(config: CacheConfig): Middleware {
  const store = config.store ?? memoryCache()
  const maxAgeSec = config.maxAge
  const swrSec = config.staleWhileRevalidate ?? 0
  const maxAgeMs = maxAgeSec * 1000
  const staleLimitMs = maxAgeMs + swrSec * 1000
  const methods = new Set(config.methods ?? ["GET", "HEAD"])
  const maxEntryBytes = config.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
  const keyOf = config.key ?? anonymousOnly
  // Resolves to the shared entry, or `undefined` when the response can't be shared.
  const inFlight = new Map<string, Promise<CacheEntry | undefined>>()
  // A custom key means the response is caller-specific, so CDNs mustn't share it.
  const scope = config.key ? "private" : "public"
  const cacheControl =
    maxAgeSec > 0
      ? swrSec > 0
        ? `${scope}, max-age=${maxAgeSec}, stale-while-revalidate=${swrSec}`
        : `${scope}, max-age=${maxAgeSec}`
      : null

  const lead = (key: string, input: unknown, next: Next): Promise<Fetched> => {
    const fetched = refresh(input, next, store, key, staleLimitMs, maxEntryBytes)
    const shared = fetched.then(
      (r) => r.entry,
      () => undefined,
    )
    inFlight.set(key, shared)
    void shared.then(() => inFlight.delete(key))
    return fetched
  }

  const serve = (
    entry: CacheEntry,
    mode: "fresh" | "stale" | "miss",
    age: number,
    ifNoneMatch: string | null,
  ): Response =>
    ifNoneMatch !== null && matches(ifNoneMatch, entry.etag)
      ? notModified(entry, cacheControl)
      : materialize(entry, mode, Math.floor(age / 1000), cacheControl)

  const handleWithEntry = async (
    existing: CacheEntry | undefined,
    key: string,
    ifNoneMatch: string | null,
    input: unknown,
    next: Next,
  ): Promise<Response> => {
    const waiting = inFlight.get(key)
    if (existing !== undefined) {
      const age = Date.now() - existing.createdAt
      if (age <= maxAgeMs) return serve(existing, "fresh", age, ifNoneMatch)
      if (age <= staleLimitMs) {
        // A failed refresh keeps the stale entry until it expires.
        if (waiting === undefined) lead(key, input, next).catch(() => {})
        return serve(existing, "stale", age, ifNoneMatch)
      }
    }
    if (waiting !== undefined) {
      const entry = await waiting
      if (entry !== undefined) return serve(entry, "miss", 0, ifNoneMatch)
      const out = await next()
      return out instanceof Response ? out : coerce(out)
    }
    const fetched = await lead(key, input, next)
    return fetched.entry ? serve(fetched.entry, "miss", 0, ifNoneMatch) : fetched.response
  }

  const mw: Middleware = ({ req, ctx, input, next }) => {
    if (!methods.has(req.method) || req.headers.has("range")) return next()
    const extra = keyOf({ req, ctx })
    if (extra === null) return next()
    const key = extra === "" ? `${req.method} ${req.url}` : `${req.method} ${req.url} ${extra}`
    const ifNoneMatch = req.headers.get("if-none-match")
    const existing = store.get(key)
    if (isThenable<CacheEntry | undefined>(existing)) {
      return existing.then((e) => handleWithEntry(e, key, ifNoneMatch, input, next))
    }
    return handleWithEntry(existing, key, ifNoneMatch, input, next)
  }

  return tagMiddleware(mw, "@hyper/cache")
}

/** Whether one caller's response is safe to give to another. */
function isShareable(res: Response): boolean {
  // A 206 is one client's slice of the body.
  if (!res.ok || res.status === 206) return false
  const h = res.headers
  if (h.has("set-cookie")) return false
  if (/\b(private|no-store|no-cache)\b/i.test(h.get("cache-control") ?? "")) return false
  if (h.get("content-type")?.startsWith("text/event-stream")) return false
  if (h.has("content-encoding")) return false
  // An uncompressed body suits every client, so varying on encoding alone is fine.
  const vary = h.get("vary")
  return vary === null || vary.toLowerCase() === "accept-encoding"
}

async function readBoundedBytes(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = res.headers.get("content-length")
  if (declared !== null) {
    const parsed = Number(declared)
    if (Number.isFinite(parsed) && parsed > maxBytes) return null
  }
  const cloned = res.clone()
  if (cloned.body === null) return new Uint8Array(0)
  const reader = cloned.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

interface SideEffectContextLike {
  readonly hasResponseSideEffects?: boolean
  applyResponseSideEffects?(res: Response): Response
}

async function refresh(
  input: unknown,
  next: Next,
  store: CacheStore,
  key: string,
  ttlMs: number,
  maxEntryBytes: number,
): Promise<Fetched> {
  const out = await next()
  let res = out instanceof Response ? out : coerce(out)
  // Flush handler `cookies()` and `responseHeaders` before checking `isShareable`,
  // so `Set-Cookie`, `Cache-Control: private|no-store`, and `Vary` are never cached.
  const sideEffects = input as SideEffectContextLike | null | undefined
  if (
    sideEffects?.hasResponseSideEffects === true &&
    typeof sideEffects.applyResponseSideEffects === "function"
  ) {
    res = sideEffects.applyResponseSideEffects(res)
  }
  if (!isShareable(res)) return { response: res }
  const body = await readBoundedBytes(res, maxEntryBytes)
  if (body === null) return { response: res }
  const headers: Record<string, string> = {}
  res.headers.forEach((v, k) => {
    headers[k] = v
  })
  const entry: CacheEntry = {
    status: res.status,
    headers,
    body,
    etag: `W/"${xxh3(body)}"`,
    createdAt: Date.now(),
  }
  const saved = store.set(key, entry, ttlMs)
  if (isThenable(saved)) await saved
  return { entry }
}

function materialize(
  entry: CacheEntry,
  mode: "fresh" | "stale" | "miss",
  age: number,
  cacheControl: string | null,
): Response {
  const h = new Headers(entry.headers)
  h.set("etag", entry.etag)
  h.set("age", age.toString())
  h.set("x-cache", mode)
  if (cacheControl !== null) {
    h.set("cache-control", cacheControl)
  }
  return new Response(entry.body, { status: entry.status, headers: h })
}

/** `If-None-Match` holds `*` or a list of tags, compared without their weak marker. */
function matches(header: string, etag: string): boolean {
  if (header.trim() === "*") return true
  const opaque = (tag: string): string => tag.trim().replace(/^W\//, "")
  return header.split(",").some((tag) => opaque(tag) === opaque(etag))
}

function notModified(entry: CacheEntry, cacheControl: string | null): Response {
  const headers = new Headers({ etag: entry.etag })
  const { vary } = entry.headers
  if (vary !== undefined) headers.set("vary", vary)
  if (cacheControl !== null) headers.set("cache-control", cacheControl)
  return new Response(null, { status: 304, headers })
}
