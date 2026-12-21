/**
 * CSRF double-submit protection for cookie-authenticated routes.
 *
 * Strategy: on every response where a session is active, we issue a
 * non-HttpOnly `csrf` cookie containing a random token. For mutating
 * methods (POST/PUT/PATCH/DELETE), we verify that the client echoed
 * the token back in the `X-CSRF-Token` header (constant-time compare).
 *
 * Usage:
 *
 *   const sess = session({ secret: env.SESSION_SECRET })
 *   const guard = csrfGuard()
 *   route.post("/mutate").use(sess).use(guard).handle(...)
 *
 * Or pre-bind the pair:
 *
 *   const { session: sess, csrf: guard } = sessionWithCsrf({ secret })
 *
 * Pure-bearer endpoints that deliberately ignore cookies can omit
 * `csrfGuard()` — it only acts when `ctx.session` is present.
 */

import { randomBytes, timingSafeEqual } from "node:crypto"
import { type HandlerReturn, type Middleware, coerce, createError, isThenable } from "@hyper/core"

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

  const attachCsrfCookie = (out: HandlerReturn): Response => {
    const res = out instanceof Response ? out : coerce(out)
    res.headers.append("set-cookie", `${cookieName}=${newToken()}${cookieSuffix}`)
    return res
  }

  const mw: Middleware = ({ ctx, req, next }) => {
    const sess = (ctx as { session?: { id?: string } }).session
    if (!sess) return next()

    // Only protect requests whose session was *loaded from* an incoming
    // cookie. Freshly-minted sessions (first-time login) don't have a
    // csrf cookie to echo yet — that would create a chicken-and-egg block.
    const isEstablished = !!sess.id
    const cookieToken = readCookie(req, cookieName)

    if (isEstablished && !exempt.has(req.method)) {
      const headerToken = req.headers.get(headerName)
      if (!cookieToken || !headerToken || !constantTimeEq(cookieToken, headerToken)) {
        throw createError({
          status: 403,
          code: "csrf_token_mismatch",
          message: "Missing or invalid CSRF token.",
          why: "Mutating request from a cookie-authenticated session without a matching CSRF token.",
          fix: `Include the '${headerName}' header with the value from the '${cookieName}' cookie. Non-browser clients should use bearer auth instead of cookies.`,
        })
      }
    }

    const out = next()
    if (cookieToken) return out
    if (isThenable<HandlerReturn>(out)) {
      return out.then(attachCsrfCookie)
    }
    return attachCsrfCookie(out)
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
