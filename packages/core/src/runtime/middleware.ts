/**
 * Re-entrant route middleware compiler and lifecycle hook helpers.
 */

import { isThenable } from "../schema/standard.ts"
import type {
  AppContext,
  HandlerReturn,
  HttpMethod,
  InternalHandlerCtx,
  Route,
  RouteHandler,
} from "../types.ts"
import { RequestContext } from "./context.ts"

export interface MiddlewareArgs<C = AppContext, I = unknown> {
  readonly ctx: C
  readonly input: I
  readonly req: Request
  readonly path: string
  readonly next: (mapped?: I) => Promise<HandlerReturn> | HandlerReturn
  readonly params: Record<string, string>
  readonly defer?: (fn: () => void | Promise<unknown>) => void
}

export type Middleware<C = AppContext, I = unknown> = (
  args: MiddlewareArgs<C, I>,
) => Promise<HandlerReturn> | HandlerReturn

/** Structured error payload shape produced by Hyper error envelopes and auth middleware. */
export interface HyperErrorPayload<S extends number = number, C extends string = string> {
  readonly status: S
  readonly code: C
  readonly message: string
  readonly why?: string
  readonly fix?: string
  readonly details?: unknown
}

/**
 * Middleware carrying compile-time `TypedResponse<S, B>` errors it may emit and/or
 * `AddedCtx` context properties it guarantees on `ctx` for downstream handlers.
 * Zero runtime cost; structurally assignable to `Middleware<C, I>` everywhere.
 */
export interface TypedMiddleware<
  Errs = never,
  AddedCtx = never,
  C = AppContext,
  I = unknown,
> extends Middleware<C, I> {
  readonly __hyperErrors?: Errs
  readonly __hyperCtx?: AddedCtx
}

/** Canonical tags for built-in authentication middleware (shared by OpenAPI, MCP, and audits). */
export const AUTH_MIDDLEWARE_TAGS: readonly string[] = [
  "@hyper/auth",
  "@hyper/auth-jwt",
  "@hyper/api-key",
  "@hyper/basic-auth",
]

export type ChainRunner = (
  args: Omit<MiddlewareArgs, "next">,
  base: () => Promise<HandlerReturn> | HandlerReturn,
) => Promise<HandlerReturn> | HandlerReturn

export function onStart<C = AppContext>(
  fn: (
    args: Pick<MiddlewareArgs<C, unknown>, "ctx" | "input" | "req" | "path" | "params">,
  ) => void | Promise<void>,
): Middleware<C, unknown> {
  return ({ ctx, input, next, req, path, params }) => {
    const r = fn({ ctx, input, req, path, params })
    return isThenable(r) ? r.then(() => next()) : next()
  }
}

function afterSuccess<C>(
  fn: (args: {
    readonly ctx: C
    readonly output: HandlerReturn
    readonly req: Request
  }) => void | Promise<void>,
  ctx: C,
  output: HandlerReturn,
  req: Request,
): HandlerReturn | Promise<HandlerReturn> {
  const r = fn({ ctx, output, req })
  return isThenable(r) ? r.then(() => output) : output
}

function afterError<C>(
  fn: (args: {
    readonly ctx: C
    readonly error: unknown
    readonly req: Request
  }) => void | Promise<void>,
  ctx: C,
  error: unknown,
  req: Request,
): never | Promise<never> {
  const r = fn({ ctx, error, req })
  if (isThenable(r)) {
    return r.then(() => {
      throw error
    })
  }
  throw error
}

export function onSuccess<C = AppContext>(
  fn: (args: {
    readonly ctx: C
    readonly output: HandlerReturn
    readonly req: Request
  }) => void | Promise<void>,
): Middleware<C, unknown> {
  return ({ ctx, next, req }) => {
    const out = next()
    return isThenable<HandlerReturn>(out)
      ? out.then((output) => afterSuccess(fn, ctx, output, req))
      : afterSuccess(fn, ctx, out, req)
  }
}

export function onError<C = AppContext>(
  fn: (args: {
    readonly ctx: C
    readonly error: unknown
    readonly req: Request
  }) => void | Promise<void>,
): Middleware<C, unknown> {
  return ({ ctx, next, req }) => {
    try {
      const out = next()
      return isThenable<HandlerReturn>(out)
        ? out.then(undefined, (error: unknown) => afterError(fn, ctx, error, req))
        : out
    } catch (error) {
      return afterError(fn, ctx, error, req)
    }
  }
}

export function onFinish<C = AppContext>(
  fn: (args: {
    readonly ctx: C
    readonly output?: HandlerReturn
    readonly error?: unknown
    readonly req: Request
  }) => void | Promise<void>,
): Middleware<C, unknown> {
  return ({ ctx, next, req }) => {
    try {
      const out = next()
      return isThenable<HandlerReturn>(out)
        ? out.then(
            (output) => afterSuccess(fn, ctx, output, req),
            (error: unknown) => afterError(fn, ctx, error, req),
          )
        : afterSuccess(fn, ctx, out, req)
    } catch (error) {
      return afterError(fn, ctx, error, req)
    }
  }
}

type RouteDeriveFn = (ictx: InternalHandlerCtx) => unknown

let routeDerives: WeakMap<Middleware, RouteDeriveFn> | null = null

/** Build a tagged, fast-path-registered `.derive()` middleware shared by `RouteBuilder` and `GroupBuilder`. */
export function createRouteDeriveMiddleware(fn: RouteDeriveFn): Middleware {
  const mw: Middleware = ({ req, ctx, params, input, next }) => {
    const hctx =
      input instanceof RequestContext ? input : new RequestContext(req, params, ctx, undefined, ctx)
    const added = fn(hctx)
    if (isThenable<unknown>(added)) {
      return Promise.resolve(added).then((val) => {
        if (val && typeof val === "object") Object.assign(ctx, val)
        return next()
      })
    }
    if (added && typeof added === "object") Object.assign(ctx, added)
    return next()
  }
  ;(routeDerives ??= new WeakMap()).set(mw, fn)
  return tagMiddleware(mw, "@hyper/core:derive")
}

function runDirectDerive(
  deriveFn: RouteDeriveFn,
  ictx: InternalHandlerCtx,
  nextStep: (ictx: InternalHandlerCtx, mapped: unknown) => Promise<HandlerReturn> | HandlerReturn,
  mapped: unknown = undefined,
): Promise<HandlerReturn> | HandlerReturn {
  const added = deriveFn(ictx)
  if (isThenable<unknown>(added)) {
    return Promise.resolve(added).then((val) => {
      if (val && typeof val === "object") Object.assign(ictx.ctx, val)
      return nextStep(ictx, mapped)
    })
  }
  if (added && typeof added === "object") Object.assign(ictx.ctx, added)
  return nextStep(ictx, mapped)
}

const MW_ICTX: unique symbol = Symbol()

class RouteMwArgs implements MiddlewareArgs {
  readonly ctx: AppContext
  readonly input: unknown
  readonly req: Request
  readonly path: string
  readonly params: Record<string, string>
  readonly next: (mapped?: unknown) => Promise<HandlerReturn> | HandlerReturn
  readonly [MW_ICTX]: InternalHandlerCtx

  constructor(
    ictx: InternalHandlerCtx,
    input: unknown,
    path: string,
    next: (mapped?: unknown) => Promise<HandlerReturn> | HandlerReturn,
  ) {
    this.ctx = ictx.ctx
    this.input = input
    this.req = ictx.req
    this.path = path
    this.params = ictx.params
    this.next = next
    this[MW_ICTX] = ictx
  }

  get defer(): (fn: () => void | Promise<unknown>) => void {
    return this[MW_ICTX].defer
  }
}

/** Compile a route's middleware stack directly onto its handler without mutable chain cursors. */
export function compileRouteChain(
  middleware: readonly Middleware[],
  fn: RouteHandler,
  path: string,
): RouteHandler {
  const len = middleware.length
  if (len === 0) return fn
  if (len === 1) {
    const mw0 = middleware[0]!
    const derive0 = routeDerives?.get(mw0)
    if (derive0 !== undefined) return (ictx) => runDirectDerive(derive0, ictx, fn)
    return (ictx) => mw0(new RouteMwArgs(ictx, ictx, path, () => fn(ictx)))
  }

  type RouteStep = (
    ictx: InternalHandlerCtx,
    mapped: unknown,
  ) => Promise<HandlerReturn> | HandlerReturn

  let step: RouteStep = (ictx) => fn(ictx)
  for (let i = len - 1; i >= 0; i--) {
    const mw = middleware[i]!
    const deriveFn = routeDerives?.get(mw)
    const nextStep = step
    const isLast = i === len - 1
    step =
      deriveFn !== undefined
        ? (ictx, mapped) => runDirectDerive(deriveFn, ictx, nextStep, mapped)
        : (ictx, mapped) =>
            mw(
              new RouteMwArgs(
                ictx,
                mapped !== undefined ? mapped : ictx,
                path,
                isLast ? () => fn(ictx) : (m?: unknown) => nextStep(ictx, m),
              ),
            )
  }
  return (ictx) => step(ictx, undefined)
}

let middlewareTags: WeakMap<object, string> | null = null

/** Attach an audit/inspection tag (e.g. `"@hyper/auth"`) to a middleware without mutating it. */
export function tagMiddleware<M extends (...args: never[]) => unknown>(mw: M, tag: string): M {
  ;(middlewareTags ??= new WeakMap()).set(mw, tag)
  return mw
}

/** Explicit tag registered via `tagMiddleware()` (or legacy `__hyperTag`), if any. */
export function explicitMiddlewareTag(mw: Middleware): string | undefined {
  return middlewareTags?.get(mw) ?? (mw as { __hyperTag?: string }).__hyperTag
}

/** Tag name surfaced by `hyper security --check` and `hyper mcp --audit`. */
export function middlewareTag(mw: Middleware): string {
  return explicitMiddlewareTag(mw) ?? (mw.name || "middleware")
}

/** Wrap a route with outer middleware, clearing `staticResponse` so guards always execute. */
export function applyMiddleware<M extends HttpMethod>(
  route: Route<M>,
  middleware: readonly Middleware[],
  path: string,
): Route<M> {
  if (middleware.length === 0) return route.path === path ? route : { ...route, path }
  const { staticResponse: _dropped, ...rest } = route
  return {
    ...rest,
    path,
    kind: "fn",
    handler: compileRouteChain(middleware, route.handler, path),
    middlewareTags: [...middleware.map(middlewareTag), ...(route.middlewareTags ?? [])],
  }
}

/** Precompile a standalone middleware chain into a re-entrant runner. */
export function compileChain(middleware: readonly Middleware[]): ChainRunner {
  const len = middleware.length
  if (len === 0) return (_args, base) => base()
  type ChainStep = (
    args: Omit<MiddlewareArgs, "next">,
    base: () => Promise<HandlerReturn> | HandlerReturn,
    mapped: unknown,
  ) => Promise<HandlerReturn> | HandlerReturn

  let step: ChainStep = (_args, base) => base()
  for (let i = len - 1; i >= 0; i--) {
    const mw = middleware[i]!
    const nextStep = step
    step = (args, base, mapped) =>
      mw({
        ctx: args.ctx,
        input: mapped !== undefined ? mapped : args.input,
        req: args.req,
        path: args.path,
        params: args.params,
        next: (m?: unknown) => nextStep(args, base, m),
      })
  }
  return (args, base) => step(args, base, undefined)
}
