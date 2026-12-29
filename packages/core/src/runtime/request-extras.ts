/**
 * Per-request adapter context extras (`ctx.env`, `ctx.executionCtx`, trusted edge IP header).
 *
 * Attaches via a non-enumerable `Symbol` on the `Request` on the fast path, falling back
 * lazily to a `WeakMap` only when the incoming `Request` is frozen or non-extensible.
 */

/** Per-request context fields supplied by adapters such as `@hyper/core/cloudflare`. */
export interface RequestContextExtras {
  env?: unknown
  executionCtx?: unknown
  /** Edge-overwritten client IP header, trusted only for this request identity. */
  trustedIpHeader?: string | undefined
}

const REQUEST_EXTRAS: unique symbol = Symbol("hyper.request.extras")

interface RequestWithExtras extends Request {
  [REQUEST_EXTRAS]?: RequestContextExtras
}

let frozenRequestExtras: WeakMap<Request, RequestContextExtras> | null = null

/** Bind per-request extras for adapters that receive `(req, env, ctx)` on `fetch`. */
export function setRequestContextExtras(req: Request, extras: RequestContextExtras): void {
  try {
    ;(req as RequestWithExtras)[REQUEST_EXTRAS] = extras
  } catch {
    ;(frozenRequestExtras ??= new WeakMap()).set(req, extras)
  }
}

/** Read adapter-bound request context extras, if any. */
export function getRequestContextExtras(req: Request): RequestContextExtras | undefined {
  return (req as RequestWithExtras)[REQUEST_EXTRAS] ?? frozenRequestExtras?.get(req)
}

/** Overlay adapter-bound `env` / `executionCtx` onto a handler `ctx` object. */
export function overlayRequestContext<T extends object>(ctx: T, req: Request): T {
  const extras = getRequestContextExtras(req)
  if (extras === undefined) return ctx
  const out = ctx as T & { env?: unknown; executionCtx?: unknown }
  if (extras.env !== undefined) out.env = extras.env
  if (extras.executionCtx !== undefined) out.executionCtx = extras.executionCtx
  return ctx
}
