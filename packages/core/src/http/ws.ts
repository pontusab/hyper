/**
 * First-class WebSocket routes with CSWSH `Origin` validation, bounded payload and
 * backpressure defaults, JSON depth/prototype guards, and per-callback error isolation.
 */

import type { ServerWebSocket, WebSocketHandler } from "bun"
import type { Middleware } from "../runtime/middleware.ts"
import {
  SchemaValidationError,
  type StandardSchemaV1,
  isThenable,
  issuePath,
  parseStandardSync,
} from "../schema/standard.ts"
import {
  DEFAULT_BODY_LIMIT_BYTES,
  DEFAULT_MAX_JSON_DEPTH,
  PrototypePollutionError,
  assertJsonDepth,
  assertJsonDepthText,
  assertNoProtoKeys,
} from "../security/defaults.ts"
import { HyperError } from "../security/error.ts"
import type { AppContext, RouteMeta, WebSocketRuntime } from "../types.ts"

export interface UpgradeServer {
  upgrade<T = unknown>(
    req: Request,
    options?: { readonly data?: T; readonly headers?: HeadersInit },
  ): boolean
}

export interface WsServerOptions {
  /** Maximum message size in bytes. Default: `security.bodyLimitBytes` (1 MiB). */
  readonly maxPayloadLength?: number
  /** Idle disconnect timeout in seconds. Default: `120`. */
  readonly idleTimeout?: number
  /** Maximum queued bytes before backpressure triggers. Default: 1 MiB. */
  readonly backpressureLimit?: number
  /** Close slow sockets once `backpressureLimit` is exceeded. Default: `true`. */
  readonly closeOnBackpressureLimit?: boolean
  /** Send automatic WebSocket pings. Default: `true`. */
  readonly sendPings?: boolean
}

export type WsSocket = ServerWebSocket<WsSocketData>

export interface WsEventCtx<
  Params = Record<string, string>,
  Query = unknown,
  Headers = unknown,
  Ctx extends object = AppContext,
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
  Ctx extends object = AppContext,
> extends WsEventCtx<Params, Query, Headers, Ctx> {
  readonly message: Msg
  readonly raw: string | Buffer
}

export interface WsCloseCtx<
  Params = Record<string, string>,
  Query = unknown,
  Headers = unknown,
  Ctx extends object = AppContext,
> extends WsEventCtx<Params, Query, Headers, Ctx> {
  readonly code: number
  readonly reason: string
}

export interface WsErrorCtx<
  Params = Record<string, string>,
  Query = unknown,
  Headers = unknown,
  Ctx extends object = AppContext,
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
  Ctx extends object = AppContext,
  R extends StandardSchemaV1 | undefined = undefined,
  Out = unknown,
  Use extends readonly Middleware[] | undefined = readonly Middleware[] | undefined,
> {
  readonly params?: P
  readonly query?: Q
  readonly headers?: H
  readonly message?: M
  /** Optional server-to-client message schema for typed RPC WebSocket clients (`.subscribe()`). */
  readonly response?: R
  readonly use?: Use
  readonly meta?: RouteMeta
  /** Trusted browser origins allowed in addition to same-origin, loopback, and non-browser clients. */
  readonly allowedOrigins?: readonly string[]
  /** Opt out of default CSWSH `Origin` validation (risk: Cross-Site WebSocket Hijacking with cookies). Default: `false`. */
  readonly allowAnyOrigin?: boolean
  readonly subprotocols?: readonly string[]
  readonly open?: (ctx: WsEventCtx<Params, Query, Headers, Ctx>) => void | Promise<void>
  readonly onMessage?: (ctx: WsMessageCtx<Params, Query, Headers, Msg, Ctx>) => Out | Promise<Out>
  readonly drain?: (ctx: WsEventCtx<Params, Query, Headers, Ctx>) => void | Promise<void>
  readonly close?: (ctx: WsCloseCtx<Params, Query, Headers, Ctx>) => void | Promise<void>
  readonly error?: (ctx: WsErrorCtx<Params, Query, Headers, Ctx>) => void | Promise<void>
}

export interface WsSocketData {
  readonly req: Request
  readonly params: Record<string, string>
  readonly query: unknown
  readonly headers: unknown
  readonly ctx: AppContext
  readonly messageSchema: StandardSchemaV1 | null
  readonly maxJsonDepth: number
  readonly rejectProtoKeys: boolean
  readonly open?: (ctx: WsEventCtx) => void | Promise<void>
  readonly onMessage?: (
    ctx: WsMessageCtx<Record<string, string>, unknown, unknown, unknown>,
  ) => unknown | Promise<unknown>
  readonly drain?: (ctx: WsEventCtx) => void | Promise<void>
  readonly close?: (ctx: WsCloseCtx) => void | Promise<void>
  readonly error?: (ctx: WsErrorCtx) => void | Promise<void>
}

let upgradeServers: WeakMap<Request, UpgradeServer> | undefined

export function bindUpgradeServer(req: Request, server: unknown): void {
  if (
    server !== null &&
    typeof server === "object" &&
    typeof (server as Partial<UpgradeServer>).upgrade === "function"
  ) {
    ;(upgradeServers ??= new WeakMap()).set(req, server as UpgradeServer)
  }
}

export function getUpgradeServer(req: Request): UpgradeServer | undefined {
  return upgradeServers?.get(req)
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

function eventCtx(ws: WsSocket, data: WsSocketData): WsEventCtx {
  return {
    ws,
    req: data.req,
    params: data.params,
    query: data.query,
    headers: data.headers,
    ctx: data.ctx,
  }
}

function deliverWsError(ws: WsSocket, data: WsSocketData, err: unknown): void {
  if (data.error) {
    try {
      const out = data.error({ ...eventCtx(ws, data), error: err })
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
      // Socket may already be closed.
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
  // Pre-parse text depth check prevents stack exhaustion before JSON.parse recurses.
  if (maxJsonDepth > 0 && raw.length > maxJsonDepth * 2) assertJsonDepthText(raw, maxJsonDepth)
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
  if (maxJsonDepth > 0 && raw.length > maxJsonDepth * 2) assertJsonDepth(parsed, maxJsonDepth)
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
    if (isThenable(out)) void Promise.resolve(out).catch((err) => deliverWsError(ws, data, err))
  } catch (err) {
    deliverWsError(ws, data, err)
  }
}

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
      runIsolated(ws, data, () => data.open!(eventCtx(ws, data)))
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
        const reply = await data.onMessage!({ ...eventCtx(ws, data), message: msg, raw })
        if (reply !== undefined) sendAutoReply(ws, reply)
      })
    },

    drain(ws) {
      const data = ws.data
      if (!data.drain) return
      runIsolated(ws, data, () => data.drain!(eventCtx(ws, data)))
    },

    close(ws, code, reason) {
      const data = ws.data
      if (!data.close) return
      runIsolated(ws, data, () => data.close!({ ...eventCtx(ws, data), code, reason }))
    },
  }
}

/** WebSocket runtime capability attached by `Hyper.ws()` so HTTP-only apps never bundle `ws.ts`. */
export const WS_RUNTIME: WebSocketRuntime = {
  createHandler: createBunWebSocketHandler,
  bindServer: bindUpgradeServer,
} satisfies WebSocketRuntime
