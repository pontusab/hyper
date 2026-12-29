/**
 * @hyper/workos — WorkOS AuthKit sessions on `ctx.auth` and signed WorkOS webhooks.
 *
 *   new Hyper()
 *     .use(workosAuth(workos, { cookiePassword: env.WORKOS_COOKIE_PASSWORD }))
 *     .get("/me", async ({ ctx }) => ({ user: (await ctx.auth.require()).user }))
 */

import { type AuthExtension, authContext, authExtension } from "@hyper/auth"
import {
  type HandlerReturn,
  type Hyper,
  HyperError,
  type Middleware,
  asHyperError,
  coerce,
  errorResponse,
  platform,
  tagMiddleware,
} from "@hyper/core"
import { type WebhookHandlers, webhookEvents } from "@hyper/webhook"
import type { Event as WorkOSEvent, WorkOS } from "@workos-inc/node"

export { requireSession } from "@hyper/auth"

type WorkOSCookieSession = ReturnType<WorkOS["userManagement"]["loadSealedSession"]>
type AuthResult = Awaited<ReturnType<WorkOSCookieSession["authenticate"]>>

/** Verified WorkOS AuthKit session placed on `ctx.auth`. */
export type WorkOSSession = Extract<AuthResult, { readonly authenticated: true }>

/** Subset of `new WorkOS(...)` needed by `workosAuth()`. */
export type WorkOSAuthenticator = {
  readonly userManagement: Pick<WorkOS["userManagement"], "loadSealedSession">
}

export interface WorkOSAuthConfig {
  /**
   * 32+ character secret used to unseal the AuthKit session cookie (`WORKOS_COOKIE_PASSWORD`).
   */
  readonly cookiePassword: string
  /** Session cookie name. Default: `"wos-session"`. */
  readonly cookieName?: string
  /**
   * When `true`, expired access tokens are refreshed via `session.refresh()` and the updated
   * sealed cookie is appended to the response's `Set-Cookie` header. Default: `false`.
   */
  readonly autoRefresh?: boolean
  /** Cookie attributes used when `autoRefresh` persists a refreshed session. */
  readonly cookie?: {
    readonly path?: string
    readonly domain?: string
    readonly secure?: boolean
    readonly sameSite?: "lax" | "strict" | "none"
    readonly maxAge?: number
  }
}

const MIN_COOKIE_PASSWORD = 32
const MIN_WEBHOOK_SECRET = 16

function hasUnsafeCookieChars(
  value: string,
  disallowWhitespace: boolean,
  disallowEquals = false,
): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    if (c <= 0x1f || c === 0x7f || c === 0x3b /* ; */) return true
    if (disallowWhitespace && (c === 0x20 || c === 0x09)) return true
    if (disallowEquals && c === 0x3d /* = */) return true
  }
  return false
}

function validateCookieConfig(cookieName: string, cookie: WorkOSAuthConfig["cookie"]): void {
  if (!cookieName || hasUnsafeCookieChars(cookieName, true, true)) {
    throw new TypeError(
      `workosAuth: \`cookieName\` must be a non-empty cookie token without CR/LF, semicolons, "=", or whitespace.`,
    )
  }
  if (!cookie) return
  if (cookie.path !== undefined && hasUnsafeCookieChars(cookie.path, false)) {
    throw new TypeError(
      `workosAuth: \`cookie.path\` must not contain CR/LF, semicolons, or control characters.`,
    )
  }
  if (cookie.domain !== undefined && hasUnsafeCookieChars(cookie.domain, true)) {
    throw new TypeError(
      `workosAuth: \`cookie.domain\` must not contain CR/LF, semicolons, whitespace, or control characters.`,
    )
  }
  if (cookie.sameSite === "none" && cookie.secure === false) {
    throw new TypeError(
      `workosAuth: \`cookie.sameSite: "none"\` requires \`cookie.secure\` to be \`true\` (browsers reject non-Secure SameSite=None cookies).`,
    )
  }
}

function appendSetCookie(res: Response, setCookie: string): Response {
  // Clone headers so immutable Response objects still get Set-Cookie appended safely.
  const headers = new Headers(res.headers)
  headers.append("set-cookie", setCookie)
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

function formatSetCookie(
  name: string,
  value: string,
  opts: NonNullable<WorkOSAuthConfig["cookie"]> = {},
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${opts.path ?? "/"}`,
    "HttpOnly",
    `SameSite=${opts.sameSite === "strict" ? "Strict" : opts.sameSite === "none" ? "None" : "Lax"}`,
  ]
  if (opts.secure !== false) parts.push("Secure")
  if (opts.domain) parts.push(`Domain=${opts.domain}`)
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`)
  return parts.join("; ")
}

/**
 * Add `ctx.auth` verified from WorkOS AuthKit's sealed session cookie.
 * Uses Bun's native `Bun.CookieMap` and WorkOS's `loadSealedSession()`.
 */
export function workosAuth(
  client: WorkOSAuthenticator,
  config: WorkOSAuthConfig,
): AuthExtension<WorkOSSession> {
  const { cookiePassword, cookieName = "wos-session", autoRefresh = false, cookie } = config
  if (!cookiePassword || cookiePassword.length < MIN_COOKIE_PASSWORD) {
    throw new TypeError(
      `workosAuth: \`cookiePassword\` must be at least ${MIN_COOKIE_PASSWORD} characters. ` +
        "Why: WorkOS requires a 32+ character password to seal and unseal sessions. " +
        "Fix: set `WORKOS_COOKIE_PASSWORD` to a random 32+ character secret.",
    )
  }
  validateCookieConfig(cookieName, cookie)

  const pendingCookies = new WeakMap<Request, string>()

  const ext = authContext<WorkOSSession>({
    key: client,
    async lookup(req) {
      const header = req.headers.get("cookie")
      if (!header) return null
      const sessionData = platform.createCookieMap(header).get(cookieName)
      if (!sessionData) return null

      const session = client.userManagement.loadSealedSession({ sessionData, cookiePassword })
      const auth = await session.authenticate()
      if (auth.authenticated) return auth

      if (!autoRefresh || auth.reason !== "invalid_jwt") return null
      const refreshed = await session.refresh({ cookiePassword })
      if (!refreshed.authenticated || !refreshed.sealedSession) return null

      pendingCookies.set(req, formatSetCookie(cookieName, refreshed.sealedSession, cookie))
      // Re-authenticate the newly sealed session so `ctx.auth` carries the exact WorkOSSession shape.
      const nextAuth = await client.userManagement
        .loadSealedSession({ sessionData: refreshed.sealedSession, cookiePassword })
        .authenticate()
      return nextAuth.authenticated ? nextAuth : null
    },
  })

  if (!autoRefresh) return ext

  const refreshMw: Middleware = async ({ req, next }) => {
    let out: HandlerReturn
    try {
      out = await next()
    } catch (err) {
      const setCookie = pendingCookies.get(req)
      if (!setCookie) throw err
      pendingCookies.delete(req)
      if (err instanceof HyperError) {
        return appendSetCookie(errorResponse(err), setCookie)
      }
      console.error("@hyper/workos: unhandled error after session refresh", err)
      return appendSetCookie(errorResponse(asHyperError(err)), setCookie)
    }
    const setCookie = pendingCookies.get(req)
    if (!setCookie) return out
    pendingCookies.delete(req)
    const res = out instanceof Response ? out : coerce(out as HandlerReturn)
    return appendSetCookie(res, setCookie)
  }

  return authExtension((app) => app.use(ext).use(tagMiddleware(refreshMw, "@hyper/workos")))
}

type AdaptWorkOSEvent<E> = E extends { readonly event: infer T extends string }
  ? string extends T
    ? never
    : E & { readonly type: T }
  : never

/** Known WorkOS webhook event adapted to `@hyper/webhook`'s `{ type }` discriminator. */
export type WorkOSWebhookEvent = AdaptWorkOSEvent<WorkOSEvent>

/** Subset of `new WorkOS(...)` needed by `workosWebhook()`. */
export type WorkOSWebhookVerifier = {
  readonly webhooks: Pick<WorkOS["webhooks"], "constructEvent">
}

export interface WorkOSWebhookConfig {
  /** Signing secret from the WorkOS dashboard, or several while rotating. */
  readonly secret: string | readonly string[]
  /** Route path. Default: `"/webhooks/workos"`. */
  readonly path?: string
  /** Handlers keyed by WorkOS event name (e.g. `"user.created"`, `"dsync.user.updated"`). */
  readonly on: WebhookHandlers<WorkOSWebhookEvent>
  /** Timestamp tolerance in milliseconds (WorkOS SDK units). */
  readonly tolerance?: number
  /** Largest payload read before checking the signature. Default: 1 MiB. */
  readonly maxBytes?: number
}

/**
 * Signed `POST` webhook router for WorkOS events (`workos-signature`).
 * Supports multi-secret rotation and typed handlers for every WorkOS event.
 */
export function workosWebhook(client: WorkOSWebhookVerifier, config: WorkOSWebhookConfig): Hyper {
  const { secret, path = "/webhooks/workos", on, tolerance, maxBytes } = config
  const secrets = typeof secret === "string" ? [secret] : secret
  if (
    !Array.isArray(secrets) ||
    secrets.length === 0 ||
    secrets.some((s) => typeof s !== "string" || s.length < MIN_WEBHOOK_SECRET)
  ) {
    throw new TypeError(
      "workosWebhook: `secret` is missing or too short. Why: anyone could forge WorkOS events. " +
        "Fix: set `WORKOS_WEBHOOK_SECRET` from the WorkOS dashboard.",
    )
  }

  return webhookEvents<WorkOSWebhookEvent>({
    path,
    on,
    ...(maxBytes !== undefined && { maxBytes }),
    async verify(body, headers) {
      const sigHeader = headers.get("workos-signature")
      if (!sigHeader) throw new Error("Missing workos-signature header")
      let lastError: unknown
      for (const s of secrets) {
        try {
          // Pass the exact raw bytes so WorkOS verifies the HMAC before parsing JSON.
          const event = await client.webhooks.constructEvent({
            payload: body as Parameters<WorkOS["webhooks"]["constructEvent"]>[0]["payload"],
            sigHeader,
            secret: s,
            ...(tolerance !== undefined && { tolerance }),
          })
          return {
            event: { ...event, type: event.event } as WorkOSWebhookEvent,
            id: event.id,
          }
        } catch (err) {
          lastError = err
        }
      }
      throw lastError
    },
  })
}
