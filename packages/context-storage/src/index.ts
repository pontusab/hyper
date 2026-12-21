/**
 * @hyper/context-storage — AsyncLocalStorage request context & UUIDv7 request ID.
 *
 * Lets deep service functions, database helpers, and loggers read the active
 * request's `ctx`, `req`, and `requestId` without prop-drilling through every
 * function signature.
 *
 * Automatically generates sortable UUIDv7 IDs via `Bun.randomUUIDv7()` (or
 * propagates a sanitized incoming `X-Request-Id`) and sets the response header.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import {
  type AppContext,
  type HandlerReturn,
  type Middleware,
  coerce,
  isThenable,
} from "@hyper/core"

export interface RequestStore {
  readonly ctx: AppContext
  readonly req: Request
  readonly requestId: string
  readonly path: string
}

export interface ContextStorageConfig {
  /** Header used to read/write the request ID. Default: `"x-request-id"`. */
  readonly headerName?: string
  /** Trust and propagate an incoming header value if valid. Default: `true`. */
  readonly honorIncoming?: boolean
  /** Echo the request ID back on the HTTP response. Default: `true`. */
  readonly setResponseHeader?: boolean
  /** Custom ID generator. Default: `() => Bun.randomUUIDv7()`. */
  readonly generateId?: () => string
  /** Maximum accepted incoming header length. Default: `128`. */
  readonly maxIdLength?: number
}

declare module "@hyper/core" {
  interface AppContext {
    readonly requestId?: string
  }
}

const storage = new AsyncLocalStorage<RequestStore>()
const BOUND_CTX = new WeakSet<object>()

function bindRequestIdGetter(ctx: object): void {
  if (BOUND_CTX.has(ctx)) return
  BOUND_CTX.add(ctx)
  Object.defineProperty(ctx, "requestId", {
    configurable: true,
    enumerable: true,
    get(): string | undefined {
      return storage.getStore()?.requestId
    },
  })
}

function isSafeRequestId(value: string, maxLen: number): boolean {
  if (value.length === 0 || value.length > maxLen) return false
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    // Allow printable ASCII excluding whitespace, quotes, and control chars.
    if (c < 33 || c > 126 || c === 34 || c === 39) return false
  }
  return true
}

/** Return the active `AppContext`. Throws if called outside a `contextStorage()` request. */
export function getContext<C extends AppContext = AppContext>(): C {
  const store = storage.getStore()
  if (store === undefined) {
    throw new Error(
      "@hyper/context-storage: getContext() was called outside of an active request. " +
        "Fix: register `.use(contextStorage())` on your Hyper app or route.",
    )
  }
  return store.ctx as C
}

/** Return the active `AppContext`, or `undefined` outside a request. */
export function tryGetContext<C extends AppContext = AppContext>(): C | undefined {
  return storage.getStore()?.ctx as C | undefined
}

/** Return the active `Request`. Throws if called outside a `contextStorage()` request. */
export function getRequest(): Request {
  const store = storage.getStore()
  if (store === undefined) {
    throw new Error(
      "@hyper/context-storage: getRequest() was called outside of an active request. " +
        "Fix: register `.use(contextStorage())` on your Hyper app or route.",
    )
  }
  return store.req
}

/** Return the active `Request`, or `undefined` outside a request. */
export function tryGetRequest(): Request | undefined {
  return storage.getStore()?.req
}

/** Return the active request ID, or `undefined` outside a request. */
export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId
}

/** Return the full internal `RequestStore`, or `undefined` outside a request. */
export function getRequestStore(): RequestStore | undefined {
  return storage.getStore()
}

/**
 * Middleware that runs downstream middleware and handlers inside an
 * `AsyncLocalStorage` context and attaches `ctx.requestId` + `X-Request-Id`.
 */
export function contextStorage(config: ContextStorageConfig = {}): Middleware {
  const headerName = (config.headerName ?? "x-request-id").toLowerCase()
  const honorIncoming = config.honorIncoming ?? true
  const setResponseHeader = config.setResponseHeader ?? true
  const generateId = config.generateId ?? (() => Bun.randomUUIDv7())
  const maxIdLength = config.maxIdLength ?? 128

  const attachHeader = (out: HandlerReturn, id: string): HandlerReturn => {
    if (!setResponseHeader) return out
    const res = out instanceof Response ? out : coerce(out)
    if (!res.headers.has(headerName)) {
      res.headers.set(headerName, id)
    }
    return res
  }

  return ({ ctx, req, path, next }) => {
    let requestId: string | null = null
    if (honorIncoming) {
      const incoming = req.headers.get(headerName)
      if (incoming !== null && isSafeRequestId(incoming, maxIdLength)) {
        requestId = incoming
      }
    }
    if (requestId === null) {
      requestId = generateId()
    }

    // Bind a dynamic getter backed by AsyncLocalStorage once so concurrent
    // requests sharing `staticCtx` stay 100% isolated with zero per-request cloning.
    bindRequestIdGetter(ctx)

    const store: RequestStore = { ctx, req, requestId, path }
    return storage.run(store, () => {
      const out = next()
      if (isThenable<HandlerReturn>(out)) {
        return out.then((v) => attachHeader(v, requestId))
      }
      return attachHeader(out, requestId)
    })
  }
}
