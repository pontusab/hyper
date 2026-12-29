/**
 * WinterCG Fetch handler mounting (`app.mount(prefix, handler, opts?)`).
 */

import { deriveRequest } from "../http/request.ts"
import type { Middleware } from "../runtime/middleware.ts"
import { decodeSeg } from "../runtime/router.ts"
import type { RouteMeta } from "../types.ts"
import type { HandlerCtx } from "./route.ts"

/** Any WinterCG Fetch-compatible function or `{ fetch }` object (Hono, Better Auth, Yoga, Hyper). */
export type MountHandler =
  | ((req: Request) => Response | Promise<Response>)
  | { readonly fetch: (req: Request) => Response | Promise<Response> }

export interface MountOptions {
  /** Strip the mounted prefix before forwarding the request. Defaults to `true`. */
  readonly stripPrefix?: boolean
  /** Route-scoped middleware executed before the mounted handler. */
  readonly use?: readonly Middleware[]
  /** Metadata overrides merged over `{ internal: true }`. */
  readonly meta?: RouteMeta
  /** Maximum request body size in bytes (overrides `security.bodyLimitBytes`). */
  readonly bodyLimitBytes?: number
  /** Per-route timeout in ms (overrides `security.requestTimeoutMs`). */
  readonly timeoutMs?: number
}

/** Validate and normalize a static mount prefix (`"/"` or `"/foo/bar"` without trailing slash). */
export function normalizeMountPrefix(prefix: string): string {
  if (typeof prefix !== "string" || prefix.length === 0 || !prefix.startsWith("/")) {
    throw new Error(
      `Hyper.mount: prefix must be a non-empty path starting with "/" (got ${JSON.stringify(prefix)}).`,
    )
  }
  if (
    prefix.includes("*") ||
    prefix.includes(":") ||
    prefix.includes("?") ||
    prefix.includes("#")
  ) {
    throw new Error(
      `Hyper.mount: prefix must be a static path without wildcards, parameters, or query strings (got ${JSON.stringify(prefix)}).`,
    )
  }
  if (prefix === "/") return "/"
  const trimmed = prefix.replace(/\/+$/, "")
  return trimmed === "" ? "/" : trimmed
}

/** Normalize a `MountHandler` function or `{ fetch }` object while preserving `this` binding. */
export function resolveMountFetch(
  handler: MountHandler,
): (req: Request) => Response | Promise<Response> {
  if (typeof handler === "function") return handler
  if (handler !== null && typeof handler === "object" && typeof handler.fetch === "function") {
    return (req: Request) => handler.fetch(req)
  }
  throw new Error(
    "Hyper.mount: handler must be a Fetch function `(req) => Response` or an object with a `.fetch(req)` method.",
  )
}

/**
 * Recover the still-percent-encoded wildcard suffix from `pathname` matching the
 * router's decoded `params["*"]`, invariant under nested `parent.use(prefix, sub)` remounting.
 * Collapses leading slashes so prefix stripping can never promote a path into a
 * protocol-relative pathname (`//evil.com/...`).
 */
function rawWildcardPath(pathname: string, decodedWildcard: string): string {
  for (let i = pathname.length - 1; i >= 0; i--) {
    if (pathname.charCodeAt(i) !== 47) continue
    if (decodeSeg(pathname.slice(i + 1)) === decodedWildcard) {
      return pathname.slice(i).replace(/^\/+/, "/")
    }
  }
  const safeEncoded = decodedWildcard
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/")
  return `/${safeEncoded}`.replace(/^\/+/, "/")
}

/**
 * Clone `req` with a rewritten pathname while keeping origin, query, method, headers,
 * body stream, `AbortSignal`, adapter bindings (`ctx.env` / `executionCtx`), deferred
 * trackers, and Hyper's verified `clientIp` intact across Bun, Node.js, and Workers.
 */
export function rewriteMountedRequest(req: Request, pathname: string): Request {
  const nextUrl = new URL(req.url)
  nextUrl.pathname = pathname
  return deriveRequest(req, { url: nextUrl })
}

/** Build the Hyper route handler forwarding exact (`prefix` / `prefix/`) or wildcard (`prefix/*`) matches. */
export function createMountRouteHandler(
  fetchFn: (req: Request) => Response | Promise<Response>,
  stripPrefix: boolean,
  isExact: boolean,
): (ctx: HandlerCtx) => Response | Promise<Response> {
  if (!stripPrefix) {
    return ({ req }) => fetchFn(req)
  }
  if (isExact) {
    return ({ req }) => fetchFn(rewriteMountedRequest(req, "/"))
  }
  return ({ req, url, params }) => {
    const wild = (params as Record<string, string | undefined>)["*"]
    const nextPath = wild !== undefined ? rawWildcardPath(url.pathname, wild) : "/"
    return fetchFn(rewriteMountedRequest(req, nextPath))
  }
}
