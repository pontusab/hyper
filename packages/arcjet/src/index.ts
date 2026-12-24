/**
 * @hyper/arcjet — Arcjet bot detection, shield WAF, and rate limiting wired to `clientIp()`.
 *
 *   const aj = arcjetBun({ key: env.ARCJET_KEY, rules: [shield({ mode: "LIVE" })] })
 *   new Hyper().use(arcjet(aj)).get("/api/data", () => ({ ok: true }))
 *
 * Resolves the caller's address through Hyper's `clientIp()` and passes it to Arcjet via
 * `ipSrc`, so untrusted `X-Forwarded-For` headers can never spoof another IP.
 */

import type { ArcjetDecision } from "@arcjet/bun"
import {
  type AppContext,
  type ClientIpOptions,
  HyperError,
  type Middleware,
  clientIp,
  tagMiddleware,
} from "@hyper/core"

/** Any `@arcjet/bun` client created via `arcjet(...)` or `.withRule(...)`. */
export interface ArcjetClient<P extends Record<string, unknown> = Record<string, unknown>> {
  protect(
    request: Request,
    properties?: P & {
      readonly correlationId?: string
      readonly ipSrc?: string
      readonly metadata?: Record<string, string>
    },
  ): Promise<ArcjetDecision>
}

export interface ArcjetConfig<P extends Record<string, unknown> = Record<string, unknown>> {
  /**
   * How to find the caller's address behind a proxy. By default Hyper uses the socket address
   * and ignores untrusted `X-Forwarded-For` headers.
   */
  readonly clientIp?: ClientIpOptions
  /**
   * Extra per-request properties forwarded to `client.protect(req, props)`, such as
   * `{ requested: 1 }` for token buckets or `{ email }` for email validation.
   */
  readonly props?: (args: { readonly req: Request; readonly ctx: AppContext }) => P | Promise<P>
  /**
   * Reject requests with `503` when Arcjet returns an errored decision (e.g. network timeout).
   * Default: `false` (fail-open, matching Arcjet's documented default).
   */
  readonly failClosed?: boolean
  /**
   * Custom response when a request is denied. When omitted, rate-limit denials return `429`
   * and bot/shield/email denials return `403`.
   */
  readonly onDenied?: (
    decision: ArcjetDecision,
    args: { readonly req: Request; readonly ctx: AppContext },
  ) => Response | Promise<Response>
}

const SPOOFABLE_IP_HEADERS = [
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
  "cf-connecting-ip",
  "true-client-ip",
  "x-vercel-forwarded-for",
  "fly-client-ip",
  "fastly-client-ip",
  "x-client-ip",
] as const

/**
 * Protect Hyper routes with an `@arcjet/bun` instance.
 * Passes a bodyless copy of the request so downstream handlers can still read the body,
 * and sets `ipSrc` from Hyper's `clientIp()` so callers cannot spoof their IP.
 */
export function arcjet<P extends Record<string, unknown> = Record<string, unknown>>(
  client: ArcjetClient<P>,
  config: ArcjetConfig<P> = {},
): Middleware {
  const { clientIp: ipOpts, props, failClosed = false, onDenied } = config

  const mw: Middleware = async ({ req, ctx, next }) => {
    const ip = clientIp(req, ipOpts)
    const extra = props ? await props({ req, ctx }) : ({} as P)
    const headers = new Headers(req.headers)
    // Never let untrusted client or CDN forwarding headers spoof an IP inside Arcjet.
    for (const h of SPOOFABLE_IP_HEADERS) headers.delete(h)
    const safeReq = new Request(req.url, { method: req.method, headers })

    const { ipSrc: _untrustedIpSrc, ...safeExtra } = extra as P & { readonly ipSrc?: unknown }
    const decision = await client.protect(safeReq, {
      ...(safeExtra as P),
      ...(ip !== null && { ipSrc: ip }),
    })

    if (decision.isErrored()) {
      if (failClosed) {
        throw new HyperError({
          status: 503,
          code: "security_check_unavailable",
          message: "Request protection check could not be completed.",
        })
      }
      return next()
    }

    if (decision.isDenied()) {
      if (onDenied) return onDenied(decision, { req, ctx })
      if (decision.reason.isRateLimit()) {
        const retryAfter =
          typeof decision.reason.reset === "number" && decision.reason.reset > 0
            ? Math.ceil(decision.reason.reset)
            : undefined
        return new Response(
          JSON.stringify({
            error: "rate_limit_exceeded",
            ...(retryAfter !== undefined && { retryAfter }),
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              ...(retryAfter !== undefined && { "retry-after": String(retryAfter) }),
            },
          },
        )
      }
      if (decision.reason.isEmail()) {
        throw new HyperError({
          status: 400,
          code: "invalid_email",
          message: "Email address is not allowed.",
        })
      }
      throw new HyperError({
        status: 403,
        code: decision.reason.isBot() ? "bot_detected" : "forbidden",
        message: "Request denied.",
      })
    }

    return next()
  }
  return tagMiddleware(mw, "@hyper/arcjet")
}
