/**
 * Bun adapter helpers wrapping `Bun.serve` with native per-route compilation
 * and automatic `maxRequestBodySize` sizing.
 */

import type { TLSOptions } from "bun"
import { readEnv } from "@hyper/core/platform"
import { largestBodyLimit } from "../runtime/app.ts"
import { type AppLike, type BunDevelopmentOptions, resolveApp } from "../types.ts"

export { largestBodyLimit }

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
  /** `Bun.serve` development mode (`true`, `false`, or `{ hmr, console }`). */
  readonly development?: BunDevelopmentOptions
}

/** Convenience wrapper around `Bun.serve`. Callers may always call `Bun.serve` directly. */
export function serve(api: AppLike, opts: ServeOptions = {}): ReturnType<typeof Bun.serve> {
  const resolved = resolveApp(api)
  const development =
    opts.development ??
    (resolved.pageList.length > 0 && readEnv("NODE_ENV") !== "production"
      ? { hmr: true, console: true }
      : undefined)
  const routes = resolved.routes
  const fetch = resolved.fetch
  const websocket = resolved.websocket
  const common = {
    routes,
    fetch,
    idleTimeout: opts.idleTimeout ?? 10,
    maxRequestBodySize: opts.maxRequestBodySize ?? largestBodyLimit(resolved),
    ...(opts.port !== undefined && { port: opts.port }),
    ...(opts.hostname !== undefined && { hostname: opts.hostname }),
    ...(opts.tls !== undefined && { tls: opts.tls }),
    ...(opts.http2 !== undefined && { http2: opts.http2 }),
    ...(opts.http3 !== undefined && { http3: opts.http3 }),
    ...(opts.reusePort !== undefined && { reusePort: opts.reusePort }),
    ...(development !== undefined && { development }),
  }
  // `websocket` splits `Bun.serve` options into exclusive branches, so it has to be
  // present or absent outright: a spread that may be `undefined` matches neither
  // branch once a project runs without `exactOptionalPropertyTypes` (TS default).
  if (websocket === undefined) return Bun.serve(common)
  return Bun.serve({ ...common, websocket })
}
