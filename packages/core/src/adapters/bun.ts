/**
 * Bun adapter helpers wrapping `Bun.serve` with native per-route compilation
 * and automatic `maxRequestBodySize` sizing.
 */

import type { TLSOptions } from "bun"
import { DEFAULT_BODY_LIMIT_BYTES } from "../security/defaults.ts"
import { type AppLike, resolveApp } from "../types.ts"

export interface ServeOptions {
  readonly port?: number
  readonly hostname?: string
  readonly idleTimeout?: number
  readonly tls?: TLSOptions
  /** Enable HTTP/2 in `Bun.serve`. */
  readonly http2?: boolean
  /** Also listen for HTTP/3 on the same port (experimental in Bun 1.5; requires `tls`). */
  readonly http3?: boolean
  /** Enable `SO_REUSEPORT` for multi-process scaling. */
  readonly reusePort?: boolean
  /** Native `maxRequestBodySize` in bytes. Defaults to the largest route limit. */
  readonly maxRequestBodySize?: number
  /** `Bun.serve` development flag. */
  readonly development?: boolean
}

/** Largest body limit across the app's security default and every registered route. */
export function largestBodyLimit(api: AppLike): number {
  const resolved = resolveApp(api)
  let max = resolved.config.security?.bodyLimitBytes ?? DEFAULT_BODY_LIMIT_BYTES
  for (const r of resolved.routeList) max = Math.max(max, r.meta.bodyLimitBytes ?? 0)
  return max
}

/** Convenience wrapper around `Bun.serve`. Callers may always call `Bun.serve` directly. */
export function serve(api: AppLike, opts: ServeOptions = {}): ReturnType<typeof Bun.serve> {
  const resolved = resolveApp(api)
  const serveOpts: Record<string, unknown> = {
    routes: resolved.routes,
    fetch: resolved.fetch,
    ...(resolved.websocket !== undefined && { websocket: resolved.websocket }),
    idleTimeout: opts.idleTimeout ?? 10,
    maxRequestBodySize: opts.maxRequestBodySize ?? largestBodyLimit(resolved),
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
