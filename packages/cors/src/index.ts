/**
 * @hyper/cors — strict, zero-config-wins CORS for Hyper.
 *
 * Secure by default:
 *   - origins MUST be a list or a callback; wildcard "*" is refused when
 *     credentials are on.
 *   - vary: Origin is always set.
 *   - Preflight answered via plugin pre-hook (short-circuits route match).
 *
 * Performance: array allow-lists are pre-compiled into a `Set<string>` for
 * O(1) lookup per request.
 *
 * Usage:
 *   app({ plugins: [cors({ origin: ["https://app.example.com"] })] })
 */

import type { HyperPlugin } from "@hyper/core"

export interface CorsConfig {
  readonly origin: readonly string[] | ((origin: string) => boolean) | "*"
  readonly methods?: readonly string[]
  readonly headers?: readonly string[]
  readonly credentials?: boolean
  readonly exposeHeaders?: readonly string[]
  readonly maxAge?: number
  /**
   * Opt out of the wildcard-origin hard error. Off by default.
   *
   * Passing `origin: "*"` without this flag is rejected at boot because
   * wildcard CORS effectively disables the Same-Origin Policy for your
   * API — any site on the internet can read it. If you really want that,
   * set `allowAnyOrigin: true` to acknowledge the risk.
   */
  readonly allowAnyOrigin?: boolean
}

const DEFAULT_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const
const DEFAULT_HEADERS = ["content-type", "authorization", "x-request-id"] as const

function assertValid(config: CorsConfig): void {
  if (config.credentials && config.origin === "*") {
    throw new Error(
      "cors: credentials=true is incompatible with origin='*'. " +
        "Why: browsers refuse to send credentials to wildcard origins; this configuration never works. " +
        "Fix: list the exact origins you trust in `origin: [...]`.",
    )
  }
  if (config.origin === "*" && !config.allowAnyOrigin) {
    throw new Error(
      "cors: origin='*' is refused by default. " +
        "Why: wildcard CORS lets every site on the internet read responses from your API. " +
        "Fix: pass an explicit allow-list (`origin: ['https://app.example.com']`) or a predicate " +
        "(`origin: (o) => o.endsWith('.example.com')`). If you really want public read access " +
        "(public docs, OSS metrics, etc.), set `allowAnyOrigin: true` to acknowledge the risk.",
    )
  }
}

function compileOriginResolver(originCfg: CorsConfig["origin"]): (origin: string) => string | null {
  if (originCfg === "*") return () => "*"
  if (typeof originCfg === "function") return (o) => (originCfg(o) ? o : null)
  const allowSet = new Set<string>(originCfg)
  return (o) => (allowSet.has(o) ? o : null)
}

function isPreflight(req: Request): boolean {
  return req.method === "OPTIONS" && req.headers.has("access-control-request-method")
}

let cachedPreflightDeniedInit: ResponseInit | null = null

function getPreflightDeniedInit(): ResponseInit {
  return (cachedPreflightDeniedInit ??= {
    status: 204,
    headers: new Headers({ vary: "Origin, Access-Control-Request-Headers" }),
  })
}

export function cors(config: CorsConfig): HyperPlugin {
  assertValid(config)
  const resolveOrigin = compileOriginResolver(config.origin)
  const allowMethods = (config.methods ?? DEFAULT_METHODS).join(", ")
  const allowHeaders = (config.headers ?? DEFAULT_HEADERS).join(", ")
  const exposeHeaders = config.exposeHeaders?.length ? config.exposeHeaders.join(", ") : undefined
  const maxAge = (config.maxAge ?? 600).toString()
  const credentials = Boolean(config.credentials)
  const wildcardPreflightInit: ResponseInit | null =
    config.origin === "*"
      ? {
          status: 204,
          headers: new Headers({
            vary: "Origin, Access-Control-Request-Headers",
            "access-control-allow-origin": "*",
            "access-control-allow-methods": allowMethods,
            "access-control-allow-headers": allowHeaders,
            "access-control-max-age": maxAge,
          }),
        }
      : null

  return {
    name: "@hyper/cors",
    request: {
      preRoute({ req }) {
        if (!isPreflight(req)) return
        const origin = req.headers.get("origin")
        if (!origin) return new Response(null, getPreflightDeniedInit())
        if (wildcardPreflightInit !== null) return new Response(null, wildcardPreflightInit)
        const allowed = resolveOrigin(origin)
        if (!allowed) return new Response(null, getPreflightDeniedInit())
        const headers = new Headers({
          vary: "Origin, Access-Control-Request-Headers",
          "access-control-allow-origin": allowed,
          "access-control-allow-methods": allowMethods,
          "access-control-allow-headers": allowHeaders,
          "access-control-max-age": maxAge,
        })
        if (credentials) headers.set("access-control-allow-credentials", "true")
        return new Response(null, { status: 204, headers })
      },
      // Also covers errors and 404s, which a browser would otherwise hide from the page.
      onResponse({ req, res }) {
        if (isPreflight(req)) return
        const rh = res.headers
        // Also without CORS headers, or a shared cache would reuse that copy for allowed origins.
        if (config.origin !== "*") rh.append("vary", "Origin")
        const origin = req.headers.get("origin")
        if (!origin) return
        const allowed = resolveOrigin(origin)
        if (!allowed) return
        rh.set("access-control-allow-origin", allowed)
        if (credentials) rh.set("access-control-allow-credentials", "true")
        const hasSseEncoding = rh.has("x-hyper-sse-encoding")
        if (exposeHeaders || hasSseEncoding) {
          const exposed =
            exposeHeaders && hasSseEncoding
              ? /\bx-hyper-sse-encoding\b/i.test(exposeHeaders)
                ? exposeHeaders
                : `${exposeHeaders}, x-hyper-sse-encoding`
              : (exposeHeaders ?? "x-hyper-sse-encoding")
          rh.set("access-control-expose-headers", exposed)
        }
      },
    },
  }
}
