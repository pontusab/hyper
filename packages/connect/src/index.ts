/**
 * @hyper/connect — serve Connect and gRPC-Web Protobuf services on Hyper.
 *
 *   new Hyper().use(connect({ routes }))
 *   new Hyper().use("/rpc", connect({ routes }))
 *
 * Registers each Connect procedure as a native Hyper route with `rawBody: true`,
 * running inside Hyper's full middleware, auth, rate-limit, `ctx`, and security
 * header pipeline across Bun, Node.js, and Cloudflare Workers.
 */

import {
  Code,
  ConnectError,
  type ConnectRouter,
  type ConnectRouterOptions,
  type ContextKey,
  type ContextValues,
  type HandlerContext,
  type Interceptor,
  createConnectRouter,
  createContextKey,
  createContextValues,
} from "@connectrpc/connect"
import {
  type UniversalHandler,
  universalServerRequestFromFetch,
  universalServerResponseToFetch,
} from "@connectrpc/connect/protocol"
import { type AppContext, Hyper, HyperError, type RouteMeta } from "@hyper/core"

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024

/**
 * Request headers commonly sent by browser Connect-Web and gRPC-Web clients.
 * Spread into `@hyper/cors`'s `headers` option when serving cross-origin browsers.
 */
export const CONNECT_CORS_ALLOW_HEADERS: readonly string[] = Object.freeze([
  "Content-Type",
  "Connect-Protocol-Version",
  "Connect-Timeout-Ms",
  "Grpc-Timeout",
  "X-Grpc-Web",
  "X-User-Agent",
])

/**
 * Response headers browser gRPC-Web clients need to read on cross-origin calls.
 * Spread into `@hyper/cors`'s `exposeHeaders` when serving cross-origin browsers.
 */
export const CONNECT_CORS_EXPOSE_HEADERS: readonly string[] = Object.freeze([
  "Grpc-Status",
  "Grpc-Message",
  "Grpc-Status-Details-Bin",
])

let cachedHyperContextKey: ContextKey<AppContext | undefined> | undefined

/**
 * Lazily created Connect `ContextKey` holding the active Hyper `AppContext`.
 * Prefer `getHyperContext(context)` inside service handlers for narrowed typing.
 */
export function hyperContextKey<Ctx = AppContext>(): ContextKey<Ctx | undefined> {
  cachedHyperContextKey ??= createContextKey<AppContext | undefined>(undefined, {
    description: "@hyper/connect:ctx",
  })
  return cachedHyperContextKey as unknown as ContextKey<Ctx | undefined>
}

/**
 * Read Hyper's request `ctx` (populated by `.decorate()`, `.derive()`, and middleware)
 * from inside a Connect service handler.
 */
export function getHyperContext<Ctx = AppContext>(context: HandlerContext): Ctx {
  const ctx = context.values.get(hyperContextKey<Ctx>())
  if (ctx === undefined) {
    throw new Error(
      "@hyper/connect: Hyper context is unavailable on this Connect HandlerContext. " +
        "Why: this handler was invoked outside `connect()` or a custom `contextValues` callback cleared the Hyper context key. " +
        "Fix: serve the router through `connect()` from `@hyper/connect`.",
    )
  }
  return ctx
}

/** Factory mapping Hyper's request and `ctx` into Connect `ContextValues`. */
export type ConnectContextValuesFactory<Ctx = AppContext> = (args: {
  readonly req: Request
  readonly ctx: Ctx
}) => ContextValues | Promise<ContextValues>

export interface ConnectOptions<Ctx = AppContext> extends Omit<ConnectRouterOptions, "grpc"> {
  /** Register Connect services and RPC handlers on the router. */
  readonly routes: (router: ConnectRouter) => void
  /**
   * Optional path prefix prepended to every Connect procedure path (e.g. `"/rpc"`).
   * You can also mount the returned sub-app under a prefix with `app.use("/rpc", connect({ routes }))`.
   */
  readonly prefix?: string
  /**
   * Maximum incoming request body size in bytes enforced at Hyper's request boundary
   * and forwarded as Connect's `readMaxBytes` when `readMaxBytes` is not set explicitly.
   * Defaults to `readMaxBytes` when specified, or 4 MiB (`4 * 1024 * 1024`).
   */
  readonly maxBytes?: number
  /**
   * Route metadata attached to every registered Connect procedure (for example `{ auth: false }`).
   * Defaults to `{ internal: true }` so RPC procedures stay out of REST OpenAPI/llms.txt output.
   */
  readonly meta?: RouteMeta
  /**
   * Map Hyper's `req` and `ctx` into Connect `ContextValues` available to service handlers.
   * Hyper always preserves `ctx` under `hyperContextKey()` unless explicitly overwritten.
   */
  readonly contextValues?: ConnectContextValuesFactory<Ctx>
  /**
   * Allow native gRPC (`content-type: application/grpc`) instead of failing fast with HTTP 415.
   *
   * Default: `false`. Fetch `Response` objects (`Bun.serve`, Cloudflare Workers, Web Fetch) cannot
   * send HTTP/2 response trailers required by native gRPC, so leaving this `false` turns cryptic
   * client-side `missing status` errors into an explicit `415 Unsupported Media Type`.
   * Only enable if a trailer-capable transport or proxy wraps this app.
   */
  readonly allowGrpc?: boolean
  /**
   * Redact unexpected (non-`ConnectError`, non-`HyperError`) exceptions so internal error
   * messages never reach RPC clients. Maps thrown `HyperError`s to matching Connect error codes.
   *
   * Default: `true`. Set `false` only in controlled environments where raw error messages are safe.
   */
  readonly sanitizeErrors?: boolean
  /**
   * Optional server-side hook invoked when an unexpected error is caught and redacted.
   * When omitted, unexpected errors are logged with `console.error`.
   */
  readonly onError?: (error: unknown, methodPath: string) => void
}

function normalizePrefix(prefix: string | undefined): string {
  if (prefix === undefined || prefix === "" || prefix === "/") return ""
  if (!prefix.startsWith("/")) {
    throw new TypeError(
      `connect: \`prefix\` must start with "/" (got "${prefix}"). Fix: pass a path like "/rpc".`,
    )
  }
  return prefix.replace(/\/+$/, "")
}

function isNativeGrpcContentType(raw: string | null): boolean {
  if (!raw) return false
  const semi = raw.indexOf(";")
  const media = (semi < 0 ? raw : raw.slice(0, semi)).trim().toLowerCase()
  return media === "application/grpc" || media.startsWith("application/grpc+")
}

function unsupportedNativeGrpcError(): HyperError {
  return new HyperError({
    status: 415,
    code: "grpc_trailers_unsupported",
    message: "Native gRPC requires HTTP/2 response trailers, which Fetch servers do not support.",
    why: "Fetch `Response` objects (Bun.serve, Cloudflare Workers, Web Fetch) cannot emit trailing HTTP/2 HEADERS frames carrying `grpc-status`.",
    fix: "Use the Connect or gRPC-Web protocol, place an Envoy/gRPC-Web proxy in front, or serve native gRPC over `node:http2` with `@connectrpc/connect-node`.",
  })
}

function httpStatusToConnectCode(status: number): Code {
  switch (status) {
    case 400:
      return Code.InvalidArgument
    case 401:
      return Code.Unauthenticated
    case 403:
      return Code.PermissionDenied
    case 404:
      return Code.NotFound
    case 409:
      return Code.AlreadyExists
    case 412:
      return Code.FailedPrecondition
    case 413:
    case 429:
      return Code.ResourceExhausted
    case 499:
      return Code.Canceled
    case 501:
      return Code.Unimplemented
    case 503:
      return Code.Unavailable
    case 504:
      return Code.DeadlineExceeded
    default:
      return Code.Internal
  }
}

function toSafeConnectError(
  err: unknown,
  methodPath: string,
  onError?: (error: unknown, methodPath: string) => void,
): ConnectError {
  if (err instanceof ConnectError) return err
  if (err instanceof HyperError) {
    return new ConnectError(
      err.message,
      httpStatusToConnectCode(err.status),
      undefined,
      undefined,
      err,
    )
  }
  if (onError) {
    onError(err, methodPath)
  } else {
    console.error(`hyper: Connect RPC "${methodPath}" failed:`, err)
  }
  return new ConnectError("Internal server error", Code.Internal, undefined, undefined, err)
}

function createErrorSanitizingInterceptor(
  onError?: (error: unknown, methodPath: string) => void,
): Interceptor {
  return (next) => async (req) => {
    const methodPath = `/${req.service.typeName}/${req.method.name}`
    try {
      const res = await next(req)
      if (!res.stream) return res
      const source = res.message
      const sanitizedStream: AsyncIterable<unknown> = {
        async *[Symbol.asyncIterator]() {
          try {
            for await (const msg of source) {
              yield msg
            }
          } catch (err) {
            throw toSafeConnectError(err, methodPath, onError)
          }
        },
      }
      return { ...res, message: sanitizedStream as typeof res.message }
    } catch (err) {
      throw toSafeConnectError(err, methodPath, onError)
    }
  }
}

function wrapBodyLimitErrors(body: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      try {
        for await (const chunk of body) {
          yield chunk
        }
      } catch (err) {
        if (err instanceof HyperError && err.status === 413) {
          throw new ConnectError(err.message, Code.ResourceExhausted, undefined, undefined, err)
        }
        throw err
      }
    },
  }
}

/**
 * Mount Connect and gRPC-Web Protobuf services on a Hyper app.
 *
 * Pass the returned sub-app to `.use()` (optionally with a path prefix such as `app.use("/rpc", connect(...))`).
 * Every procedure runs through Hyper's middleware, auth, rate-limit, security headers, and `ctx` pipeline.
 */
export function connect<Ctx = AppContext>(options: ConnectOptions<Ctx>): Hyper {
  const {
    routes,
    prefix,
    maxBytes,
    meta,
    contextValues,
    allowGrpc = false,
    sanitizeErrors = true,
    onError,
    interceptors: userInterceptors = [],
    shutdownSignal: userShutdownSignal,
    readMaxBytes,
    ...routerOptions
  } = options

  const effectiveMaxBytes = maxBytes ?? readMaxBytes ?? DEFAULT_MAX_BYTES
  if (!Number.isInteger(effectiveMaxBytes) || effectiveMaxBytes <= 0) {
    throw new RangeError(
      `connect: \`maxBytes\` must be a positive integer (got ${String(effectiveMaxBytes)}).`,
    )
  }

  const normalizedPrefix = normalizePrefix(prefix)
  const routeMeta: RouteMeta = { internal: true, ...meta }
  const interceptors = sanitizeErrors
    ? [...userInterceptors, createErrorSanitizingInterceptor(onError)]
    : userInterceptors

  const router = createConnectRouter({
    ...routerOptions,
    grpc: allowGrpc,
    readMaxBytes: readMaxBytes ?? effectiveMaxBytes,
    interceptors,
    ...(userShutdownSignal !== undefined && { shutdownSignal: userShutdownSignal }),
  })
  routes(router)

  const ctxKey = hyperContextKey<Ctx>()
  // Rotated on dispose() so in-flight streams abort immediately on shutdown while
  // subsequent `.close()` -> `.listen()` restarts or `testApp()` runs get a fresh signal.
  let shutdown = new AbortController()

  const sub = new Hyper().plugin({
    name: "@hyper/connect",
    dispose() {
      const current = shutdown
      shutdown = new AbortController()
      if (!current.signal.aborted) {
        current.abort(new ConnectError("Server is shutting down", Code.Unavailable))
      }
    },
  })

  const makeHandler =
    (handler: UniversalHandler) =>
    async ({
      req,
      ctx,
    }: {
      readonly req: Request
      readonly ctx: AppContext
    }): Promise<Response> => {
      if (!allowGrpc && isNativeGrpcContentType(req.headers.get("content-type"))) {
        throw unsupportedNativeGrpcError()
      }

      const typedCtx = ctx as unknown as Ctx
      const values = contextValues
        ? await contextValues({ req, ctx: typedCtx })
        : createContextValues()
      if (values.get(ctxKey) === undefined) {
        values.set(ctxKey, typedCtx)
      }

      const uReq = universalServerRequestFromFetch(req, {})
      uReq.contextValues = values
      if (
        typeof uReq.body === "object" &&
        uReq.body !== null &&
        Symbol.asyncIterator in uReq.body
      ) {
        uReq.body = wrapBodyLimitErrors(uReq.body as AsyncIterable<Uint8Array>)
      }
      uReq.signal = AbortSignal.any([uReq.signal, shutdown.signal])

      const uRes = await handler(uReq)
      return universalServerResponseToFetch(uRes)
    }

  for (const handler of router.handlers) {
    const path = normalizedPrefix
      ? `${normalizedPrefix}${handler.requestPath}`
      : handler.requestPath
    const invoke = makeHandler(handler)
    for (const method of handler.allowedMethods) {
      if (method === "POST") {
        sub.post(
          path,
          { meta: routeMeta, rawBody: true, bodyLimitBytes: effectiveMaxBytes },
          invoke,
        )
      } else if (method === "GET") {
        sub.get(path, { meta: routeMeta }, invoke)
      }
    }
  }

  return sub
}
