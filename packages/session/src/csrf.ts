/**
 * CSRF protection for cookie-authenticated routes.
 *
 * Strategy: on every response where a session is active, we issue a
 * non-HttpOnly `csrf` cookie containing a token derived from the session ID
 * (HMAC-SHA256 with the session secret). For mutating methods
 * (POST/PUT/PATCH/DELETE), we verify in constant time that the client echoed
 * the token in the `X-CSRF-Token` header AND that it matches the active
 * session, so a cookie planted before login or from a sibling subdomain
 * cannot be used after login or `session.regenerate()`.
 *
 * Usage:
 *
 *   const sess = session({ secret: env.SESSION_SECRET })
 *   const guard = csrfGuard()
 *   route.post("/mutate").use(sess).use(guard).handle(...)
 *
 * Pure-bearer endpoints that deliberately ignore cookies can omit
 * `csrfGuard()` — it only acts when `ctx.session` is present.
 */

import { randomBytes, timingSafeEqual } from "node:crypto"
import { type HandlerReturn, type Middleware, coerce, createError, isThenable } from "@hyper/core"

/** Internal channel from `session()` to `csrfGuard()` for session-bound tokens. */
export const CSRF_TOKEN: unique symbol = Symbol.for("@hyper/session/csrf-token")

/** `string` = active session token, `""` = destroyed session, `null` = no session. */
export type CsrfTokenFn = () => string | null

export interface CsrfConfig {
  readonly cookieName?: string
  readonly headerName?: string
  readonly sameSite?: "Strict" | "Lax" | "None"
  readonly secure?: boolean
  /** Methods that never require a CSRF check. Default: safe verbs. */
  readonly exemptMethods?: readonly string[]
}

const DEFAULT_EXEMPT = ["GET", "HEAD", "OPTIONS"] as const

export function csrfGuard(config: CsrfConfig = {}): Middleware {
  const cookieName = config.cookieName ?? "csrf"
  const headerName = (config.headerName ?? "x-csrf-token").toLowerCase()
  const sameSite = config.sameSite ?? "Lax"
  const secure = config.secure ?? true
  const exempt = new Set((config.exemptMethods ?? DEFAULT_EXEMPT).map((m) => m.toUpperCase()))
  const cookieSuffix = `; Path=/; SameSite=${sameSite}${secure ? "; Secure" : ""}`
  const clearCookie = `${cookieName}=; Max-Age=0${cookieSuffix}`

  const setToken = (out: HandlerReturn, token: string): Response => {
    const res = out instanceof Response ? out : coerce(out)
    res.headers.append("set-cookie", `${cookieName}=${token}${cookieSuffix}`)
    return res
  }

  const clearToken = (out: HandlerReturn): Response => {
    const res = out instanceof Response ? out : coerce(out)
    res.headers.append("set-cookie", clearCookie)
    return res
  }

  const mw: Middleware = ({ ctx, req, next }) => {
    const sess = (ctx as { session?: { id?: string; [CSRF_TOKEN]?: CsrfTokenFn } }).session
    if (!sess) return next()

    const bound = sess[CSRF_TOKEN]
    const initialId = sess.id ?? ""
    // Only enforce CSRF on cookie-loaded sessions (new logins have no csrf cookie to echo yet).
    const isEstablished = initialId !== ""
    const cookieToken = readCookie(req, cookieName)

    if (isEstablished && !exempt.has(req.method)) {
      const headerToken = req.headers.get(headerName)
      const expected = bound ? bound.call(sess) : null
      const valid =
        cookieToken !== null &&
        headerToken !== null &&
        constantTimeEq(cookieToken, headerToken) &&
        (expected === null || (expected !== "" && constantTimeEq(cookieToken, expected)))
      if (!valid) {
        throw createError({
          status: 403,
          code: "csrf_token_mismatch",
          message: "Missing or invalid CSRF token.",
          why: "Mutating request from a cookie-authenticated session without a matching CSRF token.",
          fix: `Include the '${headerName}' header with the value from the '${cookieName}' cookie. Non-browser clients should use bearer auth instead of cookies.`,
        })
      }
    }

    const syncCookie = (out: HandlerReturn): HandlerReturn => {
      if (bound) {
        const nextToken = bound.call(sess)
        if (nextToken === "") {
          return cookieToken !== null ? clearToken(out) : out
        }
        if (nextToken === null) return out
        if (cookieToken !== null && constantTimeEq(cookieToken, nextToken)) return out
        return setToken(out, nextToken)
      }
      // Fallback for custom `ctx.session` objects not created by `@hyper/session`.
      const currentId = sess.id ?? ""
      if (!currentId) return out
      if (cookieToken !== null && currentId === initialId) return out
      return setToken(out, newToken())
    }

    const out = next()
    if (isThenable<HandlerReturn>(out)) {
      return out.then(syncCookie)
    }
    return syncCookie(out)
  }
  ;(mw as unknown as { __hyperTag: string }).__hyperTag = "@hyper/session:csrf"
  return mw
}

function readCookie(req: Request, name: string): string | null {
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

function constantTimeEq(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8")
  const bb = Buffer.from(b, "utf8")
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

function newToken(): string {
  return randomBytes(24).toString("base64url")
}
