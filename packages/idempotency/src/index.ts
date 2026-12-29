/**
 * @hyper/idempotency — Idempotency-Key middleware.
 *
 *   - A retry with the same `Idempotency-Key` gets the first response back, with
 *     `Idempotent-Replayed: true`, for `ttlMs`.
 *   - Keys belong to the caller and URL that used them, so one caller can't read another's
 *     response by guessing a key.
 *   - Reusing a key with a different body is a 422: replaying would hide the change.
 *   - A retry that arrives while the first request is still running gets a 409.
 *   - Server errors, `408`, `409`, `425` and `429` aren't stored, so a retry runs the handler.
 */

import {
  type AppContext,
  type ClientIpOptions,
  type Middleware,
  clientIp,
  coerce,
  tagMiddleware,
} from "@hyper/core"
import { type CachedResponse, type IdempotencyStore, memoryStore } from "./store.ts"

export { memoryStore } from "./store.ts"
export type { CachedResponse, IdempotencyStore, MemoryStoreOptions } from "./store.ts"

export interface IdempotencyConfig extends ClientIpOptions {
  readonly store?: IdempotencyStore
  /** Default: 24h. */
  readonly ttlMs?: number
  /**
   * How long a key stays locked if the server crashes while handling it. The lock is renewed
   * while the handler runs, so a slow one isn't run twice. Default: 5 minutes.
   */
  readonly lockMs?: number
  /** Default: ["POST", "PUT", "PATCH", "DELETE"]. */
  readonly methods?: readonly string[]
  /** Maximum response body bytes to buffer and store for replay. Default: 5 MiB. */
  readonly maxEntryBytes?: number
  /**
   * Identifies the caller a key belongs to. It must stay the same across a retry. Default: the
   * signed-in user, session, or API key; otherwise the request's credential headers, or the
   * caller's socket IP (`clientIp()`). When none of those identify the caller, idempotency is
   * skipped rather than sharing an anonymous bucket across callers. Return `null` to skip.
   */
  readonly scope?: (args: { req: Request; ctx: AppContext }) => string | null
}

const DEFAULT_METHODS = /* @__PURE__ */ new Set(["POST", "PUT", "PATCH", "DELETE"])
const DAY = 24 * 60 * 60 * 1000
const DEFAULT_MAX_ENTRY_BYTES = 5 * 1024 * 1024

export function idempotency(config: IdempotencyConfig = {}): Middleware {
  const store = config.store ?? memoryStore()
  const ttl = config.ttlMs ?? DAY
  const lockMs = config.lockMs ?? 5 * 60 * 1000
  const methods = config.methods ? new Set(config.methods) : DEFAULT_METHODS
  const maxEntryBytes = config.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
  const scopeOf = config.scope ?? ((args) => callerScope(args, config))

  const mw: Middleware = async ({ req, ctx, input, next }) => {
    if (req.headers.has("range")) return next()
    const key = methods.has(req.method) ? req.headers.get("idempotency-key") : null
    if (!key) return next()

    const caller = scopeOf({ req, ctx })
    if (caller === null) return next()

    const rawCacheKey = hash([caller, key, req.method, req.url])
    const cacheKey = typeof rawCacheKey === "string" ? rawCacheKey : await rawCacheKey
    const rawFingerprint = hashBody((input as { body?: unknown } | undefined)?.body)
    const fingerprint = typeof rawFingerprint === "string" ? rawFingerprint : await rawFingerprint

    const replay = async (): Promise<Response | undefined> => {
      const cached = await store.get(cacheKey)
      if (!cached) return undefined
      if (cached.fingerprint !== undefined && cached.fingerprint !== fingerprint) {
        return problem(422, "idempotency_key_reused", key)
      }
      const headers = new Headers(cached.headers)
      const isBase64 = cached.encoding === "base64"
      headers.set("idempotent-replayed", "true")
      const body = isBase64 ? base64ToBytes(cached.body) : cached.body
      return new Response(cached.body === "" ? null : body, { status: cached.status, headers })
    }

    const cached = await replay()
    if (cached) return cached
    const owner = crypto.randomUUID()
    if (!(await store.lock(cacheKey, lockMs, owner))) {
      return problem(409, "idempotency_in_flight", key)
    }
    const stopRenewing = keepLocked(store, cacheKey, lockMs, owner)
    try {
      // The first request may have finished between the lookup and the lock.
      const finished = await replay()
      if (finished) return finished

      const out = await next()
      const res = out instanceof Response ? out : coerce(out)
      if (!isFinal(res)) return res
      const bytes = await readBoundedBytes(res, maxEntryBytes)
      if (bytes === null) return res
      const { body, encoding } = encodeBody(bytes)
      const headers: Record<string, string> = Object.create(null)
      res.headers.forEach((v, k) => {
        // Cookies are credentials: don't keep them in the store or issue them twice.
        if (k !== "set-cookie") headers[k] = v
      })
      const value: CachedResponse = {
        status: res.status,
        headers,
        body,
        createdAt: Date.now(),
        fingerprint,
        ...(encoding !== undefined && { encoding }),
      }
      await store.set(cacheKey, value, ttl)
      return res
    } finally {
      stopRenewing()
      try {
        await store.unlock(cacheKey, owner)
      } catch (e) {
        console.error("@hyper/idempotency: releasing a lock failed:", e)
      }
    }
  }

  return tagMiddleware(mw, "@hyper/idempotency")
}

function keepLocked(
  store: IdempotencyStore,
  key: string,
  lockMs: number,
  owner: string,
): () => void {
  if (store.renew === undefined) return () => {}
  const renew = async (): Promise<void> => {
    try {
      await store.renew?.(key, lockMs, owner)
    } catch (e) {
      console.error("@hyper/idempotency: renewing a lock failed:", e)
    }
  }
  // Timers can't wait longer than this, and fire at once when asked to.
  const timer = setInterval(renew, Math.min(Math.max(1, lockMs / 2), 2 ** 31 - 1))
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    timer.unref()
  }
  return () => clearInterval(timer)
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array | null> {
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
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]!
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function base64ToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

let utf8FatalDecoder: TextDecoder | null = null

function encodeBody(bytes: Uint8Array): { body: string; encoding?: "base64" } {
  try {
    return {
      body: (utf8FatalDecoder ??= new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      })).decode(bytes),
    }
  } catch {
    return { body: bytesToBase64(bytes), encoding: "base64" }
  }
}

/** A retry should repeat these, not get them back. Partial responses and event streams aren't cached. */
function isFinal(res: Response): boolean {
  if (res.status === 206 || res.status >= 500 || [408, 409, 425, 429].includes(res.status)) {
    return false
  }
  return !res.headers.get("content-type")?.startsWith("text/event-stream")
}

function callerScope(
  { req, ctx }: { req: Request; ctx: AppContext },
  ipOpts: ClientIpOptions,
): string | null {
  const c = ctx as unknown as Record<string, Record<string, unknown> | string | undefined>
  const user = c.user as Record<string, unknown> | undefined
  const id = user?.id ?? user?.sub
  if (id !== undefined && id !== null) return `user:${String(id)}`
  const session = (c.session as { id?: string } | undefined)?.id
  if (session) return `session:${session}`
  const apiKey = (c.apiKey as { id?: string } | undefined)?.id
  // `apiKey()` reports every key without metadata as "verified", so fall through for those.
  if (apiKey && apiKey !== "verified") return `key:${apiKey}`
  if (c.basicUser) return `basic:${String(c.basicUser)}`
  const h = req.headers
  const auth = h.get("authorization")
  const apiKeyHeader = h.get("x-api-key")
  const cookie = h.get("cookie")
  if (auth !== null || apiKeyHeader !== null || cookie !== null) {
    return `headers:${JSON.stringify([auth, apiKeyHeader, cookie])}`
  }
  const ip = clientIp(req, ipOpts)
  if (ip !== null) return `ip:${ip}`
  return null
}

function problem(status: number, error: string, idempotencyKey: string): Response {
  return Response.json({ error, idempotencyKey }, { status })
}

/** Core parses the body before middleware runs, so hash the parsed value. */
function hashBody(body: unknown): string | Promise<string> {
  if (body instanceof FormData) return hashFormData(body)
  if (body instanceof ArrayBuffer) return hash([new Uint8Array(body)])
  if (body instanceof Uint8Array || typeof body === "string") return hash([body])
  return hash([JSON.stringify(body) ?? ""])
}

async function hashFormData(body: FormData): Promise<string> {
  const parts: string[] = []
  for (const [name, value] of body) {
    if (typeof value === "string") {
      parts.push(name, value)
    } else {
      const fileHash = hash([new Uint8Array(await value.arrayBuffer())])
      parts.push(name, typeof fileHash === "string" ? fileHash : await fileHash)
    }
  }
  return hash(parts)
}

let utf8Encoder: TextEncoder | null = null

async function hashWebCrypto(parts: readonly (string | Uint8Array)[]): Promise<string> {
  const enc = (utf8Encoder ??= new TextEncoder())
  const chunks: Uint8Array[] = []
  let total = 0
  for (const part of parts) {
    const prefix = enc.encode(`${part.length}:`)
    const bytes = typeof part === "string" ? enc.encode(part) : part
    chunks.push(prefix, bytes)
    total += prefix.byteLength + bytes.byteLength
  }
  const buf = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    buf.set(chunk, offset)
    offset += chunk.byteLength
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf))
  let hex = ""
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i]!.toString(16).padStart(2, "0")
  }
  return hex
}

/** Length-prefixed SHA-256 hex, so `["a", "bc"]` and `["ab", "c"]` differ. Sync on Bun, Web Crypto elsewhere. */
function hash(parts: readonly (string | Uint8Array)[]): string | Promise<string> {
  if (typeof Bun !== "undefined" && typeof Bun.CryptoHasher === "function") {
    const h = new Bun.CryptoHasher("sha256")
    for (const part of parts) h.update(`${part.length}:`).update(part)
    return h.digest("hex")
  }
  return hashWebCrypto(parts)
}
