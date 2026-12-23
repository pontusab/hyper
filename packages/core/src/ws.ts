/**
 * First-class WebSocket routes for Hyper (`app.ws(path, options)`).
 *
 * Security defaults:
 *   - Runs normal Hyper middleware (`.use(auth)`, `.use(rateLimit)`, `.derive()`)
 *     BEFORE `server.upgrade()`, rejecting unauthenticated/rate-limited handshakes
 *     with standard HTTP responses (including `formatError`).
 *   - Validates the `Origin` header by default (CSWSH protection): allows same-origin,
 *     loopback (`localhost` / `127.0.0.1` / `[::1]`), non-browser clients without `Origin`,
 *     and explicit `allowedOrigins`. Refuses foreign origins with `403`.
 *   - Bounds payload size (`maxPayloadLength`, default `security.bodyLimitBytes`) and
 *     backpressure (`closeOnBackpressureLimit: true`) by default.
 *   - Runs prototype-pollution and JSON depth checks on parsed JSON messages.
 *   - Wraps every lifecycle callback (`open`, `onMessage`, `drain`, `close`) in sync + async
 *     error isolation so uncaught throws never crash the Bun server process.
 */

import type { ServerWebSocket, WebSocketHandler } from "bun"
import { HyperError } from "./error.ts"
import type { Middleware } from "./middleware.ts"
import {
  DEFAULT_BODY_LIMIT_BYTES,
  DEFAULT_MAX_JSON_DEPTH,
  PrototypePollutionError,
  assertJsonDepth,
  assertNoProtoKeys,
} from "./security.ts"
import {
  SchemaValidationError,
  type StandardSchemaV1,
  issuePath,
  isThenable,
  parseStandardSync,
} from "./standard-schema.ts"
import type { AppContext, RouteMeta } from "./types.ts"

/** Minimal Bun.Server surface needed to upgrade an HTTP request to a WebSocket. */
export interface UpgradeServer {
  upgrade<T = unknown>(
    req: Request,
    options?: { readonly data?: T; readonly headers?: HeadersInit },
  ): boolean
}

/** Server-level WebSocket resource limits passed to `Bun.serve({ websocket })`. */
export interface WsServerOptions {
  /** Maximum message size in bytes. Defaults to `security.bodyLimitBytes` (1 MiB). */
  readonly maxPayloadLength?: number
  /** Seconds before closing an idle socket. Default: 120. */
  readonly idleTimeout?: number
  /** Maximum queued bytes per socket before backpressure triggers. Default: 1 MiB. */
  readonly backpressureLimit?: number
  /** Close slow sockets when `backpressureLimit` is reached. Default: `true`. */
  readonly closeOnBackpressureLimit?: boolean
  /** Automatically send WebSocket pings. Default: `true`. */
  readonly sendPings?: boolean
}

/** Public socket handle exposed to `.ws()` callbacks (Bun's native `ServerWebSocket`). */
export type WsSocket = ServerWebSocket<WsSocketData>

export interface WsEventCtx<
  Params = Record<string, string>,
  Query = unknown,
  Headers = unknown,
  Ctx extends AppContext = AppContext,
> {
  readonly ws: WsSocket
  readonly req: Request
  readonly params: Params
  readonly query: Query
  readonly headers: Headers
  readonly ctx: Ctx
}

export interface WsMessageCtx<
  Params = Record<string, string>,
  Query = unknown,
  Headers = unknown,
  Msg = string | Buffer,
  Ctx extends AppContext = AppContext,
> extends WsEventCtx<Params, Query, Headers, Ctx> {
  readonly message: Msg
  /** Raw wire frame delivered by Bun before JSON parsing / schema validation. */
  readonly raw: string | Buffer
}

export interface WsCloseCtx<
  Params = Record<string, string>,
  Query = unknown,
  Headers = unknown,
  Ctx extends AppContext = AppContext,
> extends WsEventCtx<Params, Query, Headers, Ctx> {
  readonly code: number
  readonly reason: string
}

export interface WsErrorCtx<
  Params = Record<string, string>,
  Query = unknown,
  Headers = unknown,
  Ctx extends AppContext = AppContext,
> extends WsEventCtx<Params, Query, Headers, Ctx> {
  readonly error: unknown
}

export interface WsRouteOpts<
  P extends StandardSchemaV1 | undefined = undefined,
  Q extends StandardSchemaV1 | undefined = undefined,
  H extends StandardSchemaV1 | undefined = undefined,
  M extends StandardSchemaV1 | undefined = undefined,
  Params = Record<string, string>,
  Query = unknown,
  Headers = unknown,
  Msg = string | Buffer,
  Ctx extends AppContext = AppContext,
> {
  readonly params?: P
  readonly query?: Q
  readonly headers?: H
  /** Standard Schema validating every incoming message. JSON text is auto-parsed first. */
  readonly message?: M
  readonly use?: readonly Middleware[]
  readonly meta?: RouteMeta
  /**
   * Trusted browser origins allowed to connect (e.g. `["https://app.example.com"]`).
   * Same-origin requests, loopback (`localhost` / `127.0.0.1` / `[::1]`), and
   * non-browser clients sending no `Origin` header are always allowed.
   */
  readonly allowedOrigins?: readonly string[]
  /**
   * Opt out of default `Origin` validation (risk: Cross-Site WebSocket Hijacking
   * if cookie auth is used). Default: `false`.
   */
  readonly allowAnyOrigin?: boolean
  /** Supported `Sec-WebSocket-Protocol` subprotocols (first client match is negotiated). */
  readonly subprotocols?: readonly string[]
  readonly open?: (ctx: WsEventCtx<Params, Query, Headers, Ctx>) => void | Promise<void>
  readonly onMessage?: (
    ctx: WsMessageCtx<Params, Query, Headers, Msg, Ctx>,
  ) => unknown | Promise<unknown>
  readonly drain?: (ctx: WsEventCtx<Params, Query, Headers, Ctx>) => void | Promise<void>
  readonly close?: (ctx: WsCloseCtx<Params, Query, Headers, Ctx>) => void | Promise<void>
  readonly error?: (ctx: WsErrorCtx<Params, Query, Headers, Ctx>) => void | Promise<void>
}

/** Internal per-socket state stored on `ws.data`. */
export interface WsSocketData {
  readonly req: Request
  readonly params: Record<string, string>
  readonly query: unknown
  readonly headers: unknown
  readonly ctx: AppContext
  readonly messageSchema: StandardSchemaV1 | null
  readonly maxJsonDepth: number
  readonly rejectProtoKeys: boolean
  readonly open?: (ctx: WsEventCtx<any, any, any, any>) => void | Promise<void>
  readonly onMessage?: (ctx: WsMessageCtx<any, any, any, any, any>) => unknown | Promise<unknown>
  readonly drain?: (ctx: WsEventCtx<any, any, any, any>) => void | Promise<void>
  readonly close?: (ctx: WsCloseCtx<any, any, any, any>) => void | Promise<void>
  readonly error?: (ctx: WsErrorCtx<any, any, any, any>) => void | Promise<void>
}

/** Internal route metadata key marking a `.ws()` route (propagates through sub-apps). */
export const WS_ROUTE_META_KEY = "__hyperWs" as const

const upgradeServers = new WeakMap<Request, UpgradeServer>()

/** Associate `req` with the `Bun.Server` that received it (only called on WS-enabled apps). */
export function bindUpgradeServer(req: Request, server: unknown): void {
  if (
    server !== null &&
    typeof server === "object" &&
    typeof (server as Partial<UpgradeServer>).upgrade === "function"
  ) {
    upgradeServers.set(req, server as UpgradeServer)
  }
}

export function getUpgradeServer(req: Request): UpgradeServer | undefined {
  return upgradeServers.get(req)
}

function isLoopbackUrl(raw: string): boolean {
  if (!URL.canParse(raw)) return false
  const { hostname } = new URL(raw)
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
}

export function checkWsOrigin(
  req: Request,
  allowedOrigins: ReadonlySet<string> | null,
  allowAnyOrigin: boolean,
): void {
  if (allowAnyOrigin) return
  const origin = req.headers.get("origin")
  if (origin === null) return
  if (allowedOrigins !== null && allowedOrigins.has(origin)) return
  if (URL.canParse(req.url)) {
    const reqOrigin = new URL(req.url).origin
    if (reqOrigin === origin) return
    if (isLoopbackUrl(req.url) && isLoopbackUrl(origin)) return
  }
  throw new HyperError({
    status: 403,
    code: "ws_origin_forbidden",
    message: "WebSocket origin is not allowed.",
    why: "The request Origin header is not same-origin or listed in allowedOrigins.",
    fix: "Add the client origin to `allowedOrigins` on the `.ws()` route.",
  })
}

export function negotiateSubprotocol(
  req: Request,
  supported: readonly string[] | undefined,
): string | undefined {
  if (!supported || supported.length === 0) return undefined
  const raw = req.headers.get("sec-websocket-protocol")
  if (!raw) return undefined
  const requested = raw.split(",").map((s) => s.trim())
  for (let i = 0; i < requested.length; i++) {
    const candidate = requested[i]!
    if (candidate && supported.includes(candidate)) return candidate
  }
  return undefined
}

function sendAutoReply(ws: WsSocket, value: unknown): void {
  if (value === undefined || value === null) return
  if (typeof value === "string" || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    ws.send(value as string | ArrayBuffer | Uint8Array)
    return
  }
  ws.send(JSON.stringify(value))
}

function sendValidationFrame(ws: WsSocket, err: SchemaValidationError | HyperError): void {
  if (err instanceof SchemaValidationError) {
    ws.send(
      JSON.stringify({
        error: {
          code: "validation_failed",
          message: "WebSocket message failed validation.",
          details: {
            issues: err.issues.map((i) => ({ path: issuePath(i), message: i.message })),
          },
        },
      }),
    )
    return
  }
  ws.send(
    JSON.stringify({
      error: {
        code: err.code ?? "ws_invalid_message",
        message: err.message,
      },
    }),
  )
}

function deliverWsError(ws: WsSocket, data: WsSocketData, err: unknown): void {
  if (data.error) {
    try {
      const out = data.error({
        ws,
        req: data.req,
        params: data.params,
        query: data.query,
        headers: data.headers,
        ctx: data.ctx,
        error: err,
      })
      if (isThenable(out)) {
        void Promise.resolve(out).catch((hookErr) => {
          console.error("hyper: websocket error hook failed", hookErr)
        })
      }
      return
    } catch (hookErr) {
      console.error("hyper: websocket error hook failed", hookErr)
      return
    }
  }
  if (err instanceof SchemaValidationError || err instanceof HyperError) {
    try {
      sendValidationFrame(ws, err)
    } catch {
      // socket may already be closed
    }
    return
  }
  console.error("hyper: unhandled websocket error", err)
}

function parseIncomingPayload(
  raw: string | Buffer,
  maxJsonDepth: number,
  rejectProtoKeys: boolean,
): unknown {
  if (typeof raw !== "string") return raw
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HyperError({
      status: 400,
      code: "invalid_json",
      message: "WebSocket message is not valid JSON.",
    })
  }
  if (maxJsonDepth > 0 && raw.length > maxJsonDepth * 2) {
    assertJsonDepth(parsed, maxJsonDepth)
  }
  if (rejectProtoKeys) {
    try {
      assertNoProtoKeys(parsed)
    } catch (e) {
      if (e instanceof PrototypePollutionError) {
        throw new HyperError({
          status: 400,
          code: "prototype_pollution_rejected",
          message: e.message,
        })
      }
      throw e
    }
  }
  return parsed
}

function runIsolated(ws: WsSocket, data: WsSocketData, fn: () => unknown): void {
  try {
    const out = fn()
    if (isThenable(out)) {
      void Promise.resolve(out).catch((err) => deliverWsError(ws, data, err))
    }
  } catch (err) {
    deliverWsError(ws, data, err)
  }
}

/**
 * Create the shared `Bun.serve({ websocket })` handler dispatching to per-route
 * callbacks stored on `ws.data`.
 */
export function createBunWebSocketHandler(
  opts: WsServerOptions = {},
  defaultMaxPayloadBytes: number = DEFAULT_BODY_LIMIT_BYTES,
): WebSocketHandler<WsSocketData> {
  return {
    maxPayloadLength: opts.maxPayloadLength ?? defaultMaxPayloadBytes,
    idleTimeout: opts.idleTimeout ?? 120,
    backpressureLimit: opts.backpressureLimit ?? 1024 * 1024,
    closeOnBackpressureLimit: opts.closeOnBackpressureLimit ?? true,
    sendPings: opts.sendPings ?? true,

    open(ws) {
      const data = ws.data
      if (!data.open) return
      runIsolated(ws, data, () =>
        data.open!({
          ws,
          req: data.req,
          params: data.params,
          query: data.query,
          headers: data.headers,
          ctx: data.ctx,
        }),
      )
    },

    message(ws, raw) {
      const data = ws.data
      if (!data.onMessage) return
      runIsolated(ws, data, async () => {
        let msg: unknown = raw
        if (data.messageSchema !== null) {
          const candidate = parseIncomingPayload(
            raw,
            data.maxJsonDepth ?? DEFAULT_MAX_JSON_DEPTH,
            data.rejectProtoKeys,
          )
          msg = await parseStandardSync(data.messageSchema, candidate)
        }
        const reply = await data.onMessage!({
          ws,
          req: data.req,
          params: data.params,
          query: data.query,
          headers: data.headers,
          ctx: data.ctx,
          message: msg,
          raw,
        })
        if (reply !== undefined) sendAutoReply(ws, reply)
      })
    },

    drain(ws) {
      const data = ws.data
      if (!data.drain) return
      runIsolated(ws, data, () =>
        data.drain!({
          ws,
          req: data.req,
          params: data.params,
          query: data.query,
          headers: data.headers,
          ctx: data.ctx,
        }),
      )
    },

    close(ws, code, reason) {
      const data = ws.data
      if (!data.close) return
      runIsolated(ws, data, () =>
        data.close!({
          ws,
          req: data.req,
          params: data.params,
          query: data.query,
          headers: data.headers,
          ctx: data.ctx,
          code,
          reason,
        }),
      )
    },
  }
}
