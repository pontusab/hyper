/**
 * @hyper/cache — stale-while-revalidate + ETag + stampede protection.
 *
 * Keyed by method + URL. Only caches GET/HEAD.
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

import { type HandlerReturn, type Middleware, coerce, isThenable } from "@hyper/core"

export interface CacheEntry {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: Uint8Array<ArrayBuffer>
  readonly etag: string
  readonly createdAt: number
}

export interface CacheStore {
  get(key: string): CacheEntry | undefined | Promise<CacheEntry | undefined>
  set(key: string, value: CacheEntry): void | Promise<void>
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
}

export function cache(config: CacheConfig): Middleware {
  const store = config.store ?? memoryCache()
  const maxAgeSec = config.maxAge
  const swrSec = config.staleWhileRevalidate ?? 0
  const maxAgeMs = maxAgeSec * 1000
  const staleLimitMs = maxAgeMs + swrSec * 1000
  const methods = new Set(config.methods ?? ["GET", "HEAD"])
  const inFlight = new Map<string, Promise<CacheEntry>>()
  const cacheControl =
    maxAgeSec > 0
      ? swrSec > 0
        ? `public, max-age=${maxAgeSec}, stale-while-revalidate=${swrSec}`
        : `public, max-age=${maxAgeSec}`
      : null

  const handleWithEntry = (
    existing: CacheEntry | undefined,
    key: string,
    now: number,
    ifNoneMatch: string | null,
    next: () => Promise<HandlerReturn> | HandlerReturn,
  ): Response | Promise<Response> => {
    if (existing !== undefined) {
      const age = now - existing.createdAt
      if (age <= maxAgeMs) {
        if (ifNoneMatch !== null && ifNoneMatch === existing.etag) {
          return notModified(existing.etag)
        }
        return materialize(existing, "fresh", Math.floor(age / 1000), cacheControl)
      }
      if (age <= staleLimitMs) {
        if (!inFlight.has(key)) {
          inFlight.set(
            key,
            refresh(next, store, key)
              .catch(() => existing)
              .finally(() => inFlight.delete(key)),
          )
        }
        if (ifNoneMatch !== null && ifNoneMatch === existing.etag) {
          return notModified(existing.etag)
        }
        return materialize(existing, "stale", Math.floor(age / 1000), cacheControl)
      }
    }

    let p = inFlight.get(key)
    if (p === undefined) {
      p = refresh(next, store, key)
      inFlight.set(key, p)
      p.finally(() => inFlight.delete(key))
    }
    return p.then((entry) => {
      if (ifNoneMatch !== null && ifNoneMatch === entry.etag) return notModified(entry.etag)
      return materialize(entry, "miss", 0, cacheControl)
    })
  }

  return ({ req, next }) => {
    if (!methods.has(req.method)) return next()
    const key = `${req.method} ${req.url}`
    const now = Date.now()
    const ifNoneMatch = req.headers.get("if-none-match")
    const existing = store.get(key)
    if (isThenable<CacheEntry | undefined>(existing)) {
      return existing.then((e) => handleWithEntry(e, key, now, ifNoneMatch, next))
    }
    return handleWithEntry(existing, key, now, ifNoneMatch, next)
  }
}

async function refresh(
  next: () => Promise<HandlerReturn> | HandlerReturn,
  store: CacheStore,
  key: string,
): Promise<CacheEntry> {
  const out = await next()
  const res = out instanceof Response ? out : coerce(out)
  const body = new Uint8Array(await res.clone().arrayBuffer())
  const headers: Record<string, string> = {}
  res.headers.forEach((v, k) => {
    headers[k] = v
  })
  const etag = `W/"${etagOfSync(body)}"`
  const entry: CacheEntry = {
    status: res.status,
    headers,
    body,
    etag,
    createdAt: Date.now(),
  }
  if (res.status >= 200 && res.status < 300) {
    const saved = store.set(key, entry)
    if (isThenable(saved)) await saved
  }
  return entry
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

function notModified(etag: string): Response {
  return new Response(null, { status: 304, headers: { etag } })
}

function etagOfSync(buf: Uint8Array<ArrayBuffer>): string {
  const xx = (Bun as unknown as { hash?: { xxHash3?: (b: Uint8Array) => bigint } }).hash?.xxHash3
  if (xx) return xx(buf).toString(16)
  return new Bun.CryptoHasher("sha1").update(buf).digest("hex")
}
