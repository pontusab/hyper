/**
 * @hyper/session — signed-cookie session middleware.
 *
 * - Cookie stores a short opaque id; payload lives in the pluggable
 *   `SessionStore` (in-memory by default).
 * - Session id is HMAC-signed; mismatch = session discarded, no 500.
 * - Rolling expiration by default; consumer can opt into absolute.
 * - `ctx.session.set/get/destroy/regenerate` for handler use.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import {
  type HandlerReturn,
  type Middleware,
  type TypedMiddleware,
  coerce,
  isThenable,
  tagMiddleware,
} from "@hyper/core"
import { CSRF_TOKEN, readCookieValue } from "./csrf.ts"

export { csrfGuard, type CsrfConfig } from "./csrf.ts"

export interface SessionStore {
  get(
    id: string,
  ): Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>
  set(id: string, data: Record<string, unknown>, ttlMs: number): void | Promise<void>
  destroy(id: string): void | Promise<void>
  /**
   * Extend the expiry without writing the data. Returns whether the session still exists.
   * Optional, but without it every request reads the data again and writes it back.
   */
  touch?(id: string, ttlMs: number): boolean | Promise<boolean>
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

export interface MemorySessionsOptions {
  /** Maximum active sessions before oldest entries are evicted. Default: 100_000. */
  readonly maxEntries?: number
}

export function memorySessions(opts: MemorySessionsOptions = {}): SessionStore {
  const maxEntries = opts.maxEntries ?? 100_000
  const m = new Map<string, { data: Record<string, unknown>; expires: number }>()
  const sweep = createSweeper(m, (v, now) => v.expires < now)
  return {
    get(id) {
      const v = m.get(id)
      if (!v) return undefined
      if (v.expires < Date.now()) {
        m.delete(id)
        return undefined
      }
      return v.data
    },
    set(id, data, ttlMs) {
      const now = Date.now()
      sweep(now)
      if (m.has(id)) m.delete(id)
      while (m.size >= maxEntries) {
        const oldestKey = m.keys().next().value
        if (oldestKey === undefined) break
        m.delete(oldestKey)
      }
      m.set(id, { data, expires: now + ttlMs })
    },
    destroy(id) {
      m.delete(id)
    },
    touch(id, ttlMs) {
      const now = Date.now()
      const v = m.get(id)
      if (!v || v.expires < now) return false
      v.expires = now + ttlMs
      return true
    },
  }
}

export interface SessionConfig {
  readonly secret: string
  readonly store?: SessionStore
  readonly cookieName?: string
  /** ms. Default: 7 days. */
  readonly ttlMs?: number
  /** Renew cookie on every request. Default: true. */
  readonly rolling?: boolean
  /** Secure cookie flag. Default: true. */
  readonly secure?: boolean
  readonly sameSite?: "Strict" | "Lax" | "None"
  /** Opt out of the 32-byte secret check. Off by default. */
  readonly allowShortSecret?: boolean
}

export const MIN_SESSION_SECRET_BYTES = 32

export function validateSessionSecret(
  secret: string,
  opts: { readonly allowShort?: boolean } = {},
): void {
  const bytes = typeof secret === "string" ? new TextEncoder().encode(secret).byteLength : 0
  if (bytes === 0) {
    throw new Error(
      `@hyper/session: secret is missing or empty; minimum is ${MIN_SESSION_SECRET_BYTES} bytes. Why: an empty HMAC secret allows anyone to forge session cookies and CSRF tokens. Fix: generate a 32+ byte secret (e.g., \`openssl rand -base64 48\`).`,
    )
  }
  if (opts.allowShort) return
  if (bytes < MIN_SESSION_SECRET_BYTES) {
    throw new Error(
      `@hyper/session: secret is ${bytes} bytes; minimum is ${MIN_SESSION_SECRET_BYTES}. Why: short HMAC secrets let an attacker forge session ids with modest compute. Fix: generate a 32+ byte secret (e.g., \`openssl rand -base64 48\`) or pass \`allowShortSecret: true\` to opt out.`,
    )
  }
}

export interface SessionHandle {
  readonly id: string
  get<T = unknown>(key: string): T | undefined
  set(key: string, value: unknown): void
  destroy(): void
  regenerate(): void
  readonly dirty: boolean
}

declare module "@hyper/core" {
  interface AppContext {
    readonly session?: SessionHandle
  }
}

const WEEK = 7 * 24 * 60 * 60 * 1000

class SessionHandleImpl implements SessionHandle {
  #id: string
  readonly #originalId: string
  readonly #existing: boolean
  readonly #data: Record<string, unknown>
  #changes: Record<string, unknown> | null = null
  readonly #secret: Buffer
  #dirty = false
  #destroyed = false
  #regenerated = false

  constructor(id: string, loaded: Record<string, unknown> | undefined, secret: Buffer) {
    this.#existing = loaded !== undefined
    this.#id = this.#existing ? id : ""
    this.#originalId = this.#id
    this.#data = loaded !== undefined ? { ...loaded } : {}
    this.#secret = secret
  }

  get id(): string {
    return this.#id
  }

  get dirty(): boolean {
    return this.#dirty
  }

  get<T = unknown>(k: string): T | undefined {
    return this.#data[k] as T | undefined
  }

  set(k: string, v: unknown): void {
    if (!this.#id) this.#id = newId()
    this.#data[k] = v
    if (this.#changes === null) this.#changes = {}
    this.#changes[k] = v
    this.#dirty = true
  }

  destroy(): void {
    this.#destroyed = true
    this.#dirty = true
  }

  regenerate(): void {
    this.#id = newId()
    this.#regenerated = true
    this.#dirty = true
  }

  [CSRF_TOKEN](): string | null {
    if (this.#destroyed) return ""
    return this.#id ? deriveCsrfSync(this.#id, this.#secret) : null
  }

  static cleanupOnError(handle: SessionHandleImpl, store: SessionStore): void | Promise<void> {
    if (handle.#destroyed && handle.#originalId) return store.destroy(handle.#originalId)
  }

  static commit(
    handle: SessionHandleImpl,
    out: HandlerReturn,
    store: SessionStore,
    cookieName: string,
    ttl: number,
    rolling: boolean,
    secretBuf: Buffer,
    clearCookie: string,
    setCookieSuffix: string,
  ): Response | Promise<Response> {
    const res = out instanceof Response ? out : coerce(out)
    if (handle.#destroyed) {
      if (!handle.#originalId) return res
      const d = store.destroy(handle.#originalId)
      if (isThenable(d)) {
        return d.then(() => {
          res.headers.append("set-cookie", clearCookie)
          return res
        })
      }
      res.headers.append("set-cookie", clearCookie)
      return res
    }
    const withCookie = (): Response => {
      const signed = signCookieSync(handle.#id, secretBuf)
      res.headers.append("set-cookie", `${cookieName}=${signed}${setCookieSuffix}`)
      return res
    }
    const save = (toSave: Record<string, unknown>): Response | Promise<Response> => {
      if (!handle.#dirty && !(rolling && handle.#id)) return res
      if (!handle.#id) handle.#id = newId()
      const saved = store.set(handle.#id, toSave, ttl)
      return isThenable(saved) ? saved.then(withCookie) : withCookie()
    }
    if (handle.#regenerated) {
      if (!handle.#id) handle.#id = newId()
      if (handle.#originalId) {
        const d = store.destroy(handle.#originalId)
        if (isThenable(d)) return d.then(() => save(handle.#data))
      }
      return save(handle.#data)
    }
    if (handle.#existing && (handle.#dirty || rolling)) {
      if (!handle.#dirty && store.touch !== undefined) {
        const alive = store.touch(handle.#id, ttl)
        if (isThenable<boolean>(alive)) return alive.then((ok) => (ok ? withCookie() : res))
        return alive ? withCookie() : res
      }
      // Another request may have changed the session or logged out while this one ran, so start
      // from what's stored now and apply only what this request set.
      const saveOver = (
        current: Record<string, unknown> | undefined,
      ): Response | Promise<Response> =>
        current === undefined
          ? res
          : save(handle.#dirty && handle.#changes ? { ...current, ...handle.#changes } : current)
      const current = store.get(handle.#id)
      return isThenable<Record<string, unknown> | undefined>(current)
        ? Promise.resolve(current).then(saveOver)
        : saveOver(current)
    }
    return save(handle.#data)
  }
}

export function session(
  config: SessionConfig,
): TypedMiddleware<never, { readonly session: SessionHandle }> {
  validateSessionSecret(config.secret, { allowShort: config.allowShortSecret ?? false })
  const store = config.store ?? memorySessions()
  const name = config.cookieName ?? "hyper.sid"
  const ttl = config.ttlMs ?? WEEK
  const rolling = config.rolling ?? true
  const secure = config.secure ?? true
  const sameSite = config.sameSite ?? "Lax"
  const secretBuf = Buffer.from(config.secret, "utf8")
  const secureFlag = secure ? "; Secure" : ""
  const clearCookie = `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=${sameSite}${secureFlag}`
  const setCookieSuffix = `; Path=/; Max-Age=${Math.floor(ttl / 1000)}; HttpOnly; SameSite=${sameSite}${secureFlag}`

  const mw: Middleware = ({ ctx, req, next }) => {
    const existingId = readSignedCookieSync(req, name, secretBuf) ?? ""

    const runWithData = (
      loaded: Record<string, unknown> | undefined,
    ): Response | Promise<Response> => {
      // Don't adopt an id the store doesn't know: whoever planted it would share the new login.
      const handle = new SessionHandleImpl(existingId, loaded, secretBuf)
      ;(ctx as { session?: SessionHandle }).session = handle

      const finish = (v: HandlerReturn): Response | Promise<Response> =>
        SessionHandleImpl.commit(
          handle,
          v,
          store,
          name,
          ttl,
          rolling,
          secretBuf,
          clearCookie,
          setCookieSuffix,
        )
      // `destroy()` signs the user out even when something fails after it.
      const fail = (error: unknown): Promise<never> => {
        const destroyed = SessionHandleImpl.cleanupOnError(handle, store)
        return Promise.resolve(destroyed).then(() => {
          throw error
        })
      }
      let out: ReturnType<typeof next>
      try {
        out = next()
      } catch (error) {
        return fail(error)
      }
      if (isThenable<HandlerReturn>(out)) return Promise.resolve(out).then(finish, fail)
      return finish(out)
    }

    if (existingId) {
      const loaded = store.get(existingId)
      if (isThenable<Record<string, unknown> | undefined>(loaded)) {
        return Promise.resolve(loaded).then(runWithData)
      }
      return runWithData(loaded)
    }
    return runWithData(undefined)
  }
  return tagMiddleware(mw, "@hyper/session")
}

function readSignedCookieSync(req: Request, name: string, secretBuf: Buffer): string | null {
  const val = readCookieValue(req, name)
  if (!val) return null
  return verifyCookieSync(val, secretBuf)
}

function newId(): string {
  return randomBytes(16).toString("hex")
}

function signCookieSync(id: string, secretBuf: Buffer): string {
  const sig = createHmac("sha256", secretBuf).update(id).digest("base64url")
  return `${id}.${sig}`
}

function deriveCsrfSync(id: string, secretBuf: Buffer): string {
  return createHmac("sha256", secretBuf).update("csrf:").update(id).digest("base64url")
}

function verifyCookieSync(value: string, secretBuf: Buffer): string | null {
  const dot = value.lastIndexOf(".")
  if (dot <= 0) return null
  const id = value.slice(0, dot)
  const sigB64 = value.slice(dot + 1)
  const expected = createHmac("sha256", secretBuf).update(id).digest()
  const actual = Buffer.from(sigB64, "base64url")
  if (expected.length !== actual.length) return null
  if (!timingSafeEqual(expected, actual)) return null
  return id
}
