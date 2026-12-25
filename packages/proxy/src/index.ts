/**
 * @hyper/proxy — zero-buffering streaming HTTP reverse proxy for Hyper.
 *
 * Streams request and response bodies directly through Bun's native `fetch()`,
 * strips RFC 9110 hop-by-hop headers, appends `X-Forwarded-*` headers,
 * enforces upstream timeouts (`504 Gateway Timeout`) and clean `502 Bad Gateway`
 * errors, and locks upstream origins against SSRF.
 */

import { type HyperPlugin, clientIp, requestPathname } from "@hyper/core"

/** Forwards a request. Pass the handler's `body` for methods that have one. */
export type Forward = (req: Request, body?: unknown) => Promise<Response>

export interface ProxyConfig {
  /** Upstream origin or base URL (e.g. `"https://api.internal:8080"`). */
  readonly target: string
  /** Optional path rewrite transform applied before appending to `target`. */
  readonly rewritePath?: (pathname: string, req: Request) => string
  /** Upstream request timeout in ms. `0` disables. Default: `30_000`. */
  readonly timeoutMs?: number
  /** Send `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Forwarded-For`. Default: `true`. */
  readonly forwardedHeaders?: boolean
  /**
   * Keep forwarding headers already on the request, appending the caller's address to
   * `X-Forwarded-For`. Only set this behind another proxy you run: otherwise clients could
   * tell the upstream they came from any address. Default: `false`.
   */
  readonly trustForwardedHeaders?: boolean
  /**
   * Redirect handling. Default: `"manual"` (so browsers follow 3xx directly).
   *
   * Security: setting `"follow"` lets an upstream redirect the proxy to arbitrary hosts
   * (including internal/metadata addresses), creating an SSRF risk and potentially leaking
   * forwarded headers or credentials. Only use `"follow"` with fully trusted upstreams.
   */
  readonly redirect?: RequestRedirect
  /** Extra headers set on every upstream request. */
  readonly headers?: Readonly<Record<string, string>>
  /** Hook to inspect or mutate outgoing upstream request headers. */
  readonly onRequest?: (headers: Headers, req: Request, targetUrl: URL) => void
  /** Hook to inspect or mutate incoming upstream response headers. */
  readonly onResponse?: (headers: Headers, res: Response, req: Request) => void
  /** Custom fetch implementation (useful for unit tests or custom TLS agents). */
  readonly fetcher?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
}

export interface ProxyPluginConfig extends ProxyConfig {
  /** URL path prefix matched in `preRoute` (e.g. `"/api/v2"`). */
  readonly prefix: string
  /** Strip `prefix` from the forwarded pathname before sending upstream. Default: `false`. */
  readonly stripPrefix?: boolean
}

const HOP_BY_HOP_HEADERS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

/** Reject percent-encoded dot segments, slashes, or backslashes on path-scoped targets. */
const ENCODED_TRAVERSAL = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%2f|%5c/i

function stripHopByHop(headers: Headers): void {
  const connection = headers.get("connection")
  if (connection !== null) {
    for (const token of connection.split(",")) {
      const name = token.trim().toLowerCase()
      if (name) headers.delete(name)
    }
  }
  for (const name of HOP_BY_HOP_HEADERS) {
    headers.delete(name)
  }
}

function validateTarget(target: string): URL {
  let url: URL
  try {
    url = new URL(target)
  } catch {
    throw new Error(
      `@hyper/proxy: invalid target URL "${target}". ` +
        'Fix: provide an absolute http(s) URL such as `"https://api.internal:8080"`.',
    )
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(
      `@hyper/proxy: unsupported protocol "${url.protocol}" in target "${target}". ` +
        "Why: reverse proxying only permits http: and https: upstreams to prevent SSRF.",
    )
  }
  return url
}

function normalizePrefix(prefix: string): string {
  if (!prefix || prefix === "/") return "/"
  let p = prefix.startsWith("/") ? prefix : `/${prefix}`
  while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1)
  return p
}

/** Set by proxies. Upstreams rely on them, so a client's own values aren't passed on. */
const FORWARDED_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-real-ip",
]

/**
 * Streaming reverse proxy.
 *
 * With `prefix`, returns a plugin that forwards every matching request before
 * routing: `app.use(proxy({ prefix: "/api", target }))`. Without it, returns a
 * function to call from a route handler: `({ req, body }) => forward(req, body)`. The body
 * is needed because core has read it by then. JSON is sent on re-serialized; to pass on
 * the exact bytes, for example for a signature check, use `prefix`.
 */
export function proxy(config: ProxyPluginConfig): HyperPlugin
export function proxy(config: ProxyConfig): Forward
export function proxy(config: ProxyConfig | ProxyPluginConfig): HyperPlugin | Forward {
  return "prefix" in config ? prefixProxy(config) : createForwarder(config)
}

function hasContent(method: string): boolean {
  return method !== "GET" && method !== "HEAD"
}

/** Turns a body core has already parsed back into one `fetch` can send. */
function restoreBody(req: Request, body: unknown, headers: Headers): BodyInit | undefined {
  if (body === undefined) {
    const length = req.headers.get("content-length")
    if (req.bodyUsed && length !== "0") {
      throw new TypeError(
        "@hyper/proxy: the request body was already read. Fix: pass it along, " +
          "`({ req, body }) => forward(req, body)`, or use `proxy({ prefix, target })`.",
      )
    }
    return undefined
  }
  headers.delete("content-length")
  if (body instanceof FormData) {
    headers.delete("content-type") // fetch adds a new one with the right boundary.
    return body
  }
  if (typeof body === "string" && !headers.get("content-type")?.includes("json")) return body
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body) || body instanceof Blob) {
    return body as BodyInit
  }
  if (headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
    return new URLSearchParams(body as Record<string, string>)
  }
  return JSON.stringify(body)
}

function createForwarder(config: ProxyConfig): Forward {
  const baseTarget = validateTarget(config.target)
  const basePath = baseTarget.pathname === "/" ? "" : baseTarget.pathname.replace(/\/+$/, "")
  const timeoutMs = config.timeoutMs ?? 30_000
  const forwardedHeaders = config.forwardedHeaders ?? true
  const trustIncoming = config.trustForwardedHeaders ?? false
  const redirect = config.redirect ?? "manual"
  const rewritePath = config.rewritePath
  const extraHeaders = config.headers ? Object.entries(config.headers) : []
  const onRequest = config.onRequest
  const onResponse = config.onResponse
  const fetcher = config.fetcher ?? fetch

  return async (req, parsedBody) => {
    const incomingUrl = new URL(req.url)
    const rewritten = rewritePath ? rewritePath(incomingUrl.pathname, req) : incomingUrl.pathname
    const normalizedPath = rewritten.startsWith("/") ? rewritten : `/${rewritten}`

    const upstreamUrl = new URL(baseTarget.origin)
    upstreamUrl.pathname = `${basePath}${normalizedPath}`
    upstreamUrl.search = incomingUrl.search

    // Guard against path-rewrite origin escapes and target base-path traversal.
    if (
      upstreamUrl.origin !== baseTarget.origin ||
      (basePath !== "" &&
        (ENCODED_TRAVERSAL.test(normalizedPath) ||
          (upstreamUrl.pathname !== basePath && !upstreamUrl.pathname.startsWith(`${basePath}/`))))
    ) {
      return new Response('{"error":"bad_gateway","code":"origin_mismatch"}', {
        status: 502,
        headers: { "content-type": "application/json" },
      })
    }

    const outHeaders = new Headers(req.headers)
    stripHopByHop(outHeaders)
    outHeaders.set("host", upstreamUrl.host)

    if (!trustIncoming) for (const name of FORWARDED_HEADERS) outHeaders.delete(name)

    if (forwardedHeaders) {
      if (!outHeaders.has("x-forwarded-host")) outHeaders.set("x-forwarded-host", incomingUrl.host)
      if (!outHeaders.has("x-forwarded-proto")) {
        outHeaders.set("x-forwarded-proto", incomingUrl.protocol.replace(":", ""))
      }
      const ip = clientIp(req)
      if (ip !== null) {
        const prev = outHeaders.get("x-forwarded-for")
        outHeaders.set("x-forwarded-for", prev ? `${prev}, ${ip}` : ip)
      }
    }

    for (let i = 0; i < extraHeaders.length; i++) {
      const pair = extraHeaders[i]!
      outHeaders.set(pair[0], pair[1])
    }

    onRequest?.(outHeaders, req, upstreamUrl)

    const method = req.method
    const body = !hasContent(method)
      ? undefined
      : req.bodyUsed || parsedBody !== undefined
        ? restoreBody(req, parsedBody, outHeaders)
        : (req.body ?? undefined)
    // Only until the response starts: a long download or event stream isn't a stuck upstream.
    const timeout = new AbortController()
    const timer =
      timeoutMs > 0
        ? setTimeout(() => timeout.abort(new DOMException("Timed out", "TimeoutError")), timeoutMs)
        : undefined
    const signal = AbortSignal.any([req.signal, timeout.signal])

    let upstreamRes: Response
    try {
      upstreamRes = await fetcher(upstreamUrl, {
        method,
        headers: outHeaders,
        redirect,
        signal,
        ...(body !== undefined && { body }),
      })
    } catch (err) {
      const isTimeout =
        timeout.signal.aborted || (err instanceof DOMException && err.name === "TimeoutError")
      return new Response(
        JSON.stringify({
          error: isTimeout ? "gateway_timeout" : "bad_gateway",
        }),
        {
          status: isTimeout ? 504 : 502,
          headers: { "content-type": "application/json" },
        },
      )
    } finally {
      clearTimeout(timer)
    }

    const resHeaders = new Headers(upstreamRes.headers)
    stripHopByHop(resHeaders)
    resHeaders.delete("server")
    onResponse?.(resHeaders, upstreamRes, req)

    return new Response(method === "HEAD" ? null : upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: resHeaders,
    })
  }
}

function prefixProxy(config: ProxyPluginConfig): HyperPlugin {
  const prefix = normalizePrefix(config.prefix)
  const prefixWithSlash = prefix === "/" ? "/" : `${prefix}/`
  const stripPrefix = config.stripPrefix ?? false
  const userRewrite = config.rewritePath

  const forward = createForwarder({
    ...config,
    rewritePath(pathname, req) {
      let nextPath = pathname
      if (stripPrefix && prefix !== "/") {
        nextPath = pathname.slice(prefix.length) || "/"
      }
      return userRewrite ? userRewrite(nextPath, req) : nextPath
    },
  })

  return {
    name: "@hyper/proxy",
    request: {
      preRoute({ req }) {
        const pathname = requestPathname(req)
        if (prefix === "/" || pathname === prefix || pathname.startsWith(prefixWithSlash)) {
          // Block percent-encoded path traversal (`..%2f`, `%5c`, etc.) on prefix-scoped
          // proxies even when `target` has no base path and `stripPrefix` is false.
          if (prefix !== "/" && !stripPrefix && ENCODED_TRAVERSAL.test(pathname)) {
            return new Response('{"error":"bad_gateway","code":"origin_mismatch"}', {
              status: 502,
              headers: { "content-type": "application/json" },
            })
          }
          return forward(req)
        }
        return undefined
      },
    },
  }
}
