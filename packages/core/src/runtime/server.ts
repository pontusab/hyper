/**
 * `Bun.serve` lifecycle, startup banner, and graceful `SIGTERM`/`SIGINT` draining
 * shared by `Hyper.listen()` and `Hyper.close()`.
 */

import type { Server, TLSOptions } from "bun"
import { largestBodyLimit } from "./app.ts"
import { type WsServerOptions, createBunWebSocketHandler } from "../http/ws.ts"
import { isThenable } from "../schema/standard.ts"
import { DEFAULT_SECURITY } from "../security/defaults.ts"
import type { BunDevelopmentOptions, HyperApp } from "../types.ts"
import { type StartupController, getStartupController } from "./app.ts"

/**
 * How `.listen()` handles env/plugin startup failures:
 * - `"strict"` (default): boot env and plugins before opening the port; throw (sync) or log and exit with code 1 (async) on failure.
 * - `"retry"`: open the port immediately, boot in the background with 1s–30s backoff, and answer `503` + `Retry-After` until ready.
 */
export type StartupMode = "strict" | "retry"

export interface ListenOptions {
  readonly port?: number
  readonly hostname?: string
  /** `Bun.serve` idle timeout in seconds. Default: `10`. */
  readonly idleTimeout?: number
  /** `Bun.serve` development mode (`true`, `false`, or `{ hmr, console }`). Defaults to `{ hmr: true, console: true }` outside production when `.page()` entries exist. */
  readonly development?: BunDevelopmentOptions
  /** Enable HTTP/2 in `Bun.serve` (typically paired with `tls`). */
  readonly http2?: boolean
  /** Also listen for HTTP/3 on the same port (experimental in Bun 1.5; requires `tls`). */
  readonly http3?: boolean
  /** TLS certificate and key options for HTTPS / HTTP/2. */
  readonly tls?: TLSOptions
  /** Enable `SO_REUSEPORT` for multi-process scaling. */
  readonly reusePort?: boolean
  /** Native `Bun.serve` `maxRequestBodySize` in bytes. Defaults to the largest route limit. */
  readonly maxRequestBodySize?: number
  /** Server-level WebSocket resource limits (overrides `new Hyper({ websocket })`). */
  readonly websocket?: WsServerOptions
  /** Print the startup banner. Default: `true` outside production. */
  readonly banner?: boolean
  /** Wire `SIGTERM`/`SIGINT` graceful draining. Default: `true`. */
  readonly drain?: boolean
  /** Maximum ms to wait for in-flight requests during signal shutdown. Default: `9_000`. */
  readonly drainTimeoutMs?: number
  /** Startup failure policy (overrides `new Hyper({ startup })`). Default: `"strict"`. */
  readonly startup?: StartupMode
}

export interface ServerDefaults {
  readonly name: string
  readonly version: string
  readonly port?: number
  readonly hostname?: string
  readonly idleTimeout?: number
  readonly development?: BunDevelopmentOptions
  readonly http2?: boolean
  readonly http3?: boolean
  readonly tls?: TLSOptions
  readonly reusePort?: boolean
  readonly maxRequestBodySize?: number
  readonly websocket?: WsServerOptions
  readonly bodyLimitBytes?: number
}

export interface DrainableServer {
  close(drain?: boolean, drainLimitMs?: number): Promise<void>
}

let activeServers: Map<DrainableServer, number> | undefined
let drainInstalled = false

function installDrainHandlersOnce(): void {
  if (drainInstalled) return
  drainInstalled = true
  const shutdown = (signal: string): void => {
    const entries = activeServers ? [...activeServers.entries()] : []
    activeServers?.clear()
    Promise.allSettled(entries.map(([s, limit]) => s.close(true, limit))).finally(() => {
      process.exit(signal === "SIGINT" ? 130 : 143)
    })
  }
  process.on("SIGTERM", () => shutdown("SIGTERM"))
  process.on("SIGINT", () => shutdown("SIGINT"))
}

export function startServer(
  owner: DrainableServer,
  built: HyperApp,
  defaults: ServerDefaults,
  opts: ListenOptions,
): Server<unknown> {
  const isProd = process.env.NODE_ENV === "production"
  const port = opts.port ?? defaults.port ?? Number(process.env.PORT ?? 3000)
  const hostname = opts.hostname ?? defaults.hostname ?? (isProd ? "0.0.0.0" : "localhost")
  const idleTimeout = opts.idleTimeout ?? defaults.idleTimeout ?? 10
  const maxRequestBodySize =
    opts.maxRequestBodySize ?? defaults.maxRequestBodySize ?? largestBodyLimit(built)
  const development =
    opts.development ??
    defaults.development ??
    (built.pageList.length > 0 && !isProd ? { hmr: true, console: true } : undefined)
  const http2 = opts.http2 ?? defaults.http2
  const http3 = opts.http3 ?? defaults.http3
  const tls = opts.tls ?? defaults.tls
  const reusePort = opts.reusePort ?? defaults.reusePort
  const bannerOn = opts.banner ?? !isProd
  const drainOn = opts.drain !== false

  const wsHandler = built.websocket
    ? opts.websocket
      ? createBunWebSocketHandler(
          { ...defaults.websocket, ...opts.websocket },
          defaults.bodyLimitBytes ?? DEFAULT_SECURITY.bodyLimitBytes,
        )
      : built.websocket
    : undefined

  const common = {
    port,
    hostname,
    routes: built.routes,
    fetch: built.fetch,
    idleTimeout,
    maxRequestBodySize,
    ...(development !== undefined && { development }),
    ...(http2 !== undefined && { http2 }),
    ...(http3 !== undefined && { http3 }),
    ...(tls !== undefined && { tls }),
    ...(reusePort !== undefined && { reusePort }),
  }

  // `websocket` splits `Bun.serve` options into exclusive branches, so it has to be
  // present or absent outright: a spread that may be `undefined` matches neither
  // branch once a project runs without `exactOptionalPropertyTypes` (TS default).
  const server =
    wsHandler === undefined ? Bun.serve(common) : Bun.serve({ ...common, websocket: wsHandler })

  if (bannerOn) {
    const n = built.routeList.length
    const p = built.pageList.length
    const scheme = tls ? "https" : "http"
    const proto = `${http2 ? " [h2]" : ""}${http3 ? " [h3]" : ""}`
    const pagePart = p > 0 ? `, ${p} ${p === 1 ? "page" : "pages"}` : ""
    console.log(
      `${defaults.name} ${defaults.version} listening on ${scheme}://${server.hostname}:${server.port}${proto} (${n} ${n === 1 ? "route" : "routes"}${pagePart})`,
    )
  }

  if (drainOn) {
    ;(activeServers ??= new Map()).set(owner, opts.drainTimeoutMs ?? 9_000)
    installDrainHandlersOnce()
  }

  return server
}

export async function stopServer(
  owner: DrainableServer,
  server: Server<unknown> | undefined,
  drain = true,
  drainLimitMs?: number,
): Promise<void> {
  if (!server) return
  activeServers?.delete(owner)
  const stopped = server.stop(!drain)
  if (drain && drainLimitMs !== undefined) {
    let limit: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<void>((resolve) => {
      limit = setTimeout(() => resolve(server.stop(true)), drainLimitMs)
    })
    try {
      await Promise.race([stopped, expired])
    } finally {
      clearTimeout(limit)
    }
  } else {
    await stopped
  }
}

const RETRY_MIN_MS = 1_000
const RETRY_MAX_MS = 30_000

export interface LaunchServerArgs {
  readonly owner: DrainableServer
  readonly built: HyperApp
  readonly defaults: ServerDefaults
  readonly opts: ListenOptions
  readonly startup: StartupMode
  readonly isActive: () => boolean
  readonly onServer: (server: Server<unknown>) => void
}

/**
 * Start `Bun.serve` according to `startup`:
 * - `"strict"`: boot env/plugins before binding the port (sync throws directly; async exits `1` on failure).
 * - `"retry"`: bind the port immediately and retry plugin boot in the background with 1s–30s backoff.
 */
export function launchServer(args: LaunchServerArgs): void {
  const { owner, built, defaults, opts, startup, isActive, onServer } = args
  const controller = getStartupController(built)

  if (startup === "strict" && controller !== undefined && !controller.isReady()) {
    const bootResult = controller.boot()
    if (isThenable(bootResult)) {
      Promise.resolve(bootResult)
        .then(() => {
          if (isActive()) onServer(startServer(owner, built, defaults, opts))
        })
        .catch(async (err) => {
          if (!isActive()) return
          console.error("hyper: startup failed", err)
          await built.dispose().catch(() => {})
          process.exit(1)
        })
      return
    }
  }

  onServer(startServer(owner, built, defaults, opts))
  if (startup === "retry" && controller !== undefined) {
    startStartupRetry(built, controller)
  }
}

function startStartupRetry(built: HyperApp, controller: StartupController): void {
  if (controller.isReady()) return
  let delayMs = RETRY_MIN_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let failed = false

  controller.onDispose(() => {
    stopped = true
    clearTimeout(timer)
    timer = undefined
  })

  const attempt = (): void => {
    if (stopped || controller.isReady()) return
    timer = undefined
    controller.setRetry("attempting")
    built.ready().then(
      () => {
        if (!stopped && failed) console.log("hyper: startup recovered")
      },
      (err) => {
        if (stopped) return
        failed = true
        const waitMs = delayMs
        delayMs = Math.min(delayMs * 2, RETRY_MAX_MS)
        controller.setRetry(Date.now() + waitMs)
        console.error(`hyper: startup failed, retrying in ${Math.ceil(waitMs / 1000)}s`, err)
        timer = setTimeout(attempt, waitMs)
      },
    )
  }

  attempt()
}
