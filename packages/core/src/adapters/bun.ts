/**
 * Bun adapter helpers.
 *
 * Thin wrappers around `Bun.serve` that mount compiled per-route native
 * handlers onto `Bun.serve({ routes })`, enable HTTP/2 and SO_REUSEPORT,
 * enforce `maxRequestBodySize` natively in Bun's Rust HTTP layer, and
 * fall through to `fetch` for mixed-segment / wildcard paths.
 */

import { DEFAULT_BODY_LIMIT_BYTES } from "../security.ts"
import type { HyperApp } from "../types.ts"

export interface ServeOptions {
  readonly port?: number
  readonly hostname?: string
  readonly idleTimeout?: number
  readonly tls?: import("bun").TLSOptions
  /** Enable HTTP/2 in Bun.serve (Bun 1.4.1+/1.5). */
  readonly http2?: boolean
  /**
   * Also listen for HTTP/3 on the same port (experimental in Bun 1.5). Needs `tls`.
   */
  readonly http3?: boolean
  /** Enable SO_REUSEPORT for multi-process scaling (explicit in Bun 1.5+). */
  readonly reusePort?: boolean
  /** Native maxRequestBodySize in bytes. Defaults to app security.bodyLimitBytes. */
  readonly maxRequestBodySize?: number
  /** Bun.serve development mode. Omitted uses Bun 1.5's production default (or --hot/--watch). */
  readonly development?: boolean
}

/** What the server has to let through for every route's own limit to decide. */
export function largestBodyLimit(app: HyperApp): number {
  let max = app.__config.security?.bodyLimitBytes ?? DEFAULT_BODY_LIMIT_BYTES
  for (const route of app.routeList) max = Math.max(max, route.meta.bodyLimitBytes ?? 0)
  return max
}

/** Convenience wrapper. Callers may always prefer `Bun.serve` directly. */
export function serve(app: HyperApp, opts: ServeOptions = {}): ReturnType<typeof Bun.serve> {
  const serveOpts: Record<string, unknown> = {
    routes: app.routes,
    fetch: app.fetch,
    idleTimeout: opts.idleTimeout ?? 10,
    maxRequestBodySize: opts.maxRequestBodySize ?? largestBodyLimit(app),
  }
  if (opts.port !== undefined) serveOpts.port = opts.port
  if (opts.hostname !== undefined) serveOpts.hostname = opts.hostname
  if (opts.tls !== undefined) serveOpts.tls = opts.tls
  if (opts.http2 !== undefined) serveOpts.http2 = opts.http2
  if (opts.http3 !== undefined) serveOpts.http3 = opts.http3
  if (opts.reusePort !== undefined) serveOpts.reusePort = opts.reusePort
  if (opts.development !== undefined) serveOpts.development = opts.development
  return Bun.serve(serveOpts as unknown as Parameters<typeof Bun.serve>[0])
}
