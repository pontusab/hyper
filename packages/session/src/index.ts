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
import { type HandlerReturn, type Middleware, coerce, isThenable } from "@hyper/core"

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

export function memorySessions(): SessionStore {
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
  if (opts.allowShort) return
  const bytes = new TextEncoder().encode(secret).byteLength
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

export function session(config: SessionConfig): Middleware {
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

  const finishSession = (
    out: HandlerReturn,
    idRef: { id: string },
    data: Record<string, unknown>,
    changes: Record<string, unknown>,
    state: { dirty: boolean; destroyed: boolean; regenerated: boolean },
    existing: boolean,
  ): Response | Promise<Response> => {
    const res = out instanceof Response ? out : coerce(out)
    if (state.destroyed) {
      if (!idRef.id) return res
      const d = store.destroy(idRef.id)
      if (isThenable(d)) {
        return d.then(() => {
          res.headers.append("set-cookie", clearCookie)
          return res
        })
      }
      res.headers.append("set-cookie", clearCookie)
      return res
    }
    const needsNewId = state.regenerated || (!idRef.id && hasOwnKeys(data))
    const withCookie = (): Response => {
      const signed = signCookieSync(idRef.id, secretBuf)
      res.headers.append("set-cookie", `${name}=${signed}${setCookieSuffix}`)
      return res
    }
    const save = (toSave: Record<string, unknown>): Response | Promise<Response> => {
      if (!state.dirty && !(rolling && idRef.id)) return res
      if (!idRef.id) idRef.id = newId()
      const saved = store.set(idRef.id, toSave, ttl)
      return isThenable(saved) ? saved.then(withCookie) : withCookie()
    }
    if (needsNewId) {
      const oldId = idRef.id
      idRef.id = newId()
      if (oldId) {
        const d = store.destroy(oldId)
        if (isThenable(d)) return d.then(() => save(data))
      }
    }
    if (existing && !state.regenerated && (state.dirty || rolling)) {
      if (!state.dirty && store.touch !== undefined) {
        const alive = store.touch(idRef.id, ttl)
        if (isThenable<boolean>(alive)) return alive.then((ok) => (ok ? withCookie() : res))
        return alive ? withCookie() : res
      }
      // Another request may have changed the session or logged out while this one ran, so start
      // from what's stored now and apply only what this request set.
      const saveOver = (
        current: Record<string, unknown> | undefined,
      ): Response | Promise<Response> =>
        current === undefined ? res : save(state.dirty ? { ...current, ...changes } : current)
      const current = store.get(idRef.id)
      return isThenable<Record<string, unknown> | undefined>(current)
        ? Promise.resolve(current).then(saveOver)
        : saveOver(current)
    }
    return save(data)
  }

  const mw: Middleware = ({ ctx, req, next }) => {
    const existingId = readSignedCookieSync(req, name, secretBuf)
    const idRef = { id: existingId ?? "" }

    const runWithData = (
      loaded: Record<string, unknown> | undefined,
    ): Response | Promise<Response> => {
      // Don't adopt an id the store doesn't know: whoever planted it would share the new login.
      if (loaded === undefined) idRef.id = ""
      const existing = loaded !== undefined
      const data: Record<string, unknown> = { ...loaded }
      const changes: Record<string, unknown> = {}
      const state = { dirty: false, destroyed: false, regenerated: false }
      const handle: SessionHandle = {
        get id() {
          return idRef.id
        },
        get<T>(k: string): T | undefined {
          return data[k] as T | undefined
        },
        set(k: string, v: unknown) {
          data[k] = v
          changes[k] = v
          state.dirty = true
        },
        destroy() {
          state.destroyed = true
          state.dirty = true
        },
        regenerate() {
          state.regenerated = true
          state.dirty = true
        },
        get dirty() {
          return state.dirty
        },
      }
      ;(ctx as { session?: SessionHandle }).session = handle

      const finish = (v: HandlerReturn): Response | Promise<Response> =>
        finishSession(v, idRef, data, changes, state, existing)
      // `destroy()` signs the user out even when something fails after it.
      const fail = (error: unknown): Promise<never> => {
        const destroyed = state.destroyed && idRef.id ? store.destroy(idRef.id) : undefined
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

    if (idRef.id) {
      const loaded = store.get(idRef.id)
      if (isThenable<Record<string, unknown> | undefined>(loaded)) {
        return Promise.resolve(loaded).then(runWithData)
      }
      return runWithData(loaded)
    }
    return runWithData(undefined)
  }
  ;(mw as unknown as { __hyperTag: string }).__hyperTag = "@hyper/session"
  return mw
}

function hasOwnKeys(obj: Record<string, unknown>): boolean {
  for (const _ in obj) return true
  return false
}

function readCookieValue(req: Request, name: string): string | null {
  const header = req.headers.get("cookie")
  if (!header) return null
  const len = header.length
  const nameLen = name.length
  let i = 0
  while (i < len) {
    while (i < len && (header.charCodeAt(i) === 32 || header.charCodeAt(i) === 59)) i++
    const semi = header.indexOf(";", i)
    const segEnd = semi === -1 ? len : semi
    const eq = header.indexOf("=", i)
    if (eq !== -1 && eq < segEnd && eq - i === nameLen && header.startsWith(name, i)) {
      return header.slice(eq + 1, segEnd)
    }
    if (semi === -1) break
    i = semi + 1
  }
  return null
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
