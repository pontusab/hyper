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

import { type AppContext, type Middleware, coerce } from "@hyper/core"
import { type IdempotencyStore, memoryStore } from "./store.ts"

export { memoryStore } from "./store.ts"
export type { CachedResponse, IdempotencyStore } from "./store.ts"

export interface IdempotencyConfig {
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
  /**
   * Identifies the caller a key belongs to. It must stay the same across a retry. Default: the
   * signed-in user, session, or API key; otherwise the request's credential headers.
   */
  readonly scope?: (args: { req: Request; ctx: AppContext }) => string
}

const DEFAULT_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])
const DAY = 24 * 60 * 60 * 1000

export function idempotency(config: IdempotencyConfig = {}): Middleware {
  const store = config.store ?? memoryStore()
  const ttl = config.ttlMs ?? DAY
  const lockMs = config.lockMs ?? 5 * 60 * 1000
  const methods = config.methods ? new Set(config.methods) : DEFAULT_METHODS
  const scopeOf = config.scope ?? callerScope

  return async ({ req, ctx, input, next }) => {
    const key = methods.has(req.method) ? req.headers.get("idempotency-key") : null
    if (!key) return next()

    const cacheKey = hash([scopeOf({ req, ctx }), key, req.method, req.url])
    const fingerprint = await hashBody((input as { body?: unknown } | undefined)?.body)

    const replay = async (): Promise<Response | undefined> => {
      const cached = await store.get(cacheKey)
      if (!cached) return undefined
      if (cached.fingerprint !== undefined && cached.fingerprint !== fingerprint) {
        return problem(422, "idempotency_key_reused", key)
      }
      const headers = new Headers(cached.headers)
      const isBase64 = headers.get(ENCODING) === "base64"
      headers.delete(ENCODING)
      headers.set("idempotent-replayed", "true")
      const body = isBase64 ? Buffer.from(cached.body, "base64") : cached.body
      return new Response(cached.body === "" ? null : body, { status: cached.status, headers })
    }

    const cached = await replay()
    if (cached) return cached
    if (!(await store.lock(cacheKey, lockMs))) {
      return problem(409, "idempotency_in_flight", key)
    }
    const stopRenewing = keepLocked(store, cacheKey, lockMs)
    try {
      // The first request may have finished between the lookup and the lock.
      const finished = await replay()
      if (finished) return finished

      const out = await next()
      const res = out instanceof Response ? out : coerce(out)
      if (!isFinal(res)) return res
      const { body, encoding } = encodeBody(await res.clone().bytes())
      const headers: Record<string, string> = encoding ? { [ENCODING]: encoding } : {}
      res.headers.forEach((v, k) => {
        // Cookies are credentials: don't keep them in the store or issue them twice.
        if (k !== "set-cookie") headers[k] = v
      })
      const value = { status: res.status, headers, body, createdAt: Date.now(), fingerprint }
      await store.set(cacheKey, value, ttl)
      return res
    } finally {
      stopRenewing()
      await store.unlock(cacheKey)
    }
  }
}

function keepLocked(store: IdempotencyStore, key: string, lockMs: number): () => void {
  if (store.renew === undefined) return () => {}
  const renew = async (): Promise<void> => {
    try {
      await store.renew?.(key, lockMs)
    } catch (e) {
      console.error("@hyper/idempotency: renewing a lock failed:", e)
    }
  }
  // Timers can't wait longer than this, and fire at once when asked to.
  const timer = setInterval(renew, Math.min(Math.max(1, lockMs / 2), 2 ** 31 - 1))
  timer.unref()
  return () => clearInterval(timer)
}

/** Marks a stored body that isn't text. Removed again before the response is replayed. */
const ENCODING = "x-hyper-body-encoding"

function encodeBody(bytes: Uint8Array): { body: string; encoding?: "base64" } {
  try {
    return { body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) }
  } catch {
    return { body: Buffer.from(bytes).toString("base64"), encoding: "base64" }
  }
}

/** A retry should repeat these, not get them back. An event stream may never end. */
function isFinal(res: Response): boolean {
  if (res.status >= 500 || [408, 409, 425, 429].includes(res.status)) return false
  return !res.headers.get("content-type")?.startsWith("text/event-stream")
}

function callerScope({ req, ctx }: { req: Request; ctx: AppContext }): string {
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
  return JSON.stringify([h.get("authorization"), h.get("x-api-key"), h.get("cookie")])
}

function problem(status: number, error: string, idempotencyKey: string): Response {
  return Response.json({ error, idempotencyKey }, { status })
}

/** Core parses the body before middleware runs, so hash the parsed value. */
async function hashBody(body: unknown): Promise<string> {
  if (body instanceof FormData) {
    const parts: string[] = []
    for (const [name, value] of body) {
      parts.push(
        name,
        typeof value === "string" ? value : hash([new Uint8Array(await value.arrayBuffer())]),
      )
    }
    return hash(parts)
  }
  if (body instanceof ArrayBuffer) return hash([new Uint8Array(body)])
  if (body instanceof Uint8Array || typeof body === "string") return hash([body])
  return hash([JSON.stringify(body) ?? ""])
}

/** Length-prefixed, so `["a", "bc"]` and `["ab", "c"]` differ. */
function hash(parts: readonly (string | Uint8Array)[]): string {
  const h = new Bun.CryptoHasher("sha256")
  for (const part of parts) h.update(`${part.length}:`).update(part)
  return h.digest("hex")
}
