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

export interface MiddlewareArgs<C = AppContext, I = unknown> {
  readonly ctx: C
  readonly input: I
  readonly req: Request
  readonly path: string
  readonly next: (mapped?: I) => Promise<HandlerReturn> | HandlerReturn
  readonly params: Record<string, string>
}

export type Middleware<C = AppContext, I = unknown> = (
  args: MiddlewareArgs<C, I>,
) => Promise<HandlerReturn> | HandlerReturn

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

export function onSuccess<C = AppContext>(
  fn: (args: {
    readonly ctx: C
    readonly output: HandlerReturn
    readonly req: Request
  }) => void | Promise<void>,
): Middleware<C, unknown> {
  return ({ ctx, next, req }) => {
    const finish = (output: HandlerReturn): HandlerReturn | Promise<HandlerReturn> => {
      const r = fn({ ctx, output, req })
      return isThenable(r) ? r.then(() => output) : output
    }
    const out = next()
    return isThenable<HandlerReturn>(out) ? out.then(finish) : finish(out)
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
    const fail = (error: unknown): never | Promise<never> => {
      const r = fn({ ctx, error, req })
      if (isThenable(r)) {
        return r.then(() => {
          throw error
        })
      }
      throw error
    }
    try {
      const out = next()
      return isThenable<HandlerReturn>(out) ? out.then(undefined, fail) : out
    } catch (error) {
      return fail(error)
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
    const ok = (output: HandlerReturn): HandlerReturn | Promise<HandlerReturn> => {
      const r = fn({ ctx, output, req })
      return isThenable(r) ? r.then(() => output) : output
    }
    const fail = (error: unknown): never | Promise<never> => {
      const r = fn({ ctx, error, req })
      if (isThenable(r)) {
        return r.then(() => {
          throw error
        })
      }
      throw error
    }
    try {
      const out = next()
      return isThenable<HandlerReturn>(out) ? out.then(ok, fail) : ok(out)
    } catch (error) {
      return fail(error)
    }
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
    return (ictx) =>
      mw0({
        ctx: ictx.ctx,
        input: ictx,
        req: ictx.req,
        path,
        params: ictx.params,
        next: () => fn(ictx),
      })
  }
  type RouteStep = (
    ictx: InternalHandlerCtx,
    ctx: AppContext,
    req: Request,
    params: Record<string, string>,
    mapped: unknown,
  ) => Promise<HandlerReturn> | HandlerReturn

  let step: RouteStep = (ictx) => fn(ictx)
  for (let i = len - 1; i >= 0; i--) {
    const mw = middleware[i]!
    const nextStep = step
    step = (ictx, ctx, req, params, mapped) =>
      mw({
        ctx,
        input: mapped !== undefined ? mapped : ictx,
        req,
        path,
        params,
        next: (m?: unknown) => nextStep(ictx, ctx, req, params, m),
      })
  }
  return (ictx) => step(ictx, ictx.ctx, ictx.req, ictx.params, undefined)
}

const MIDDLEWARE_TAGS = new WeakMap<object, string>()

/** Attach an audit/inspection tag (e.g. `"@hyper/auth"`) to a middleware without mutating it. */
export function tagMiddleware<M extends (...args: never[]) => unknown>(mw: M, tag: string): M {
  MIDDLEWARE_TAGS.set(mw, tag)
  return mw
}

/** Explicit tag registered via `tagMiddleware()` (or legacy `__hyperTag`), if any. */
export function explicitMiddlewareTag(mw: Middleware): string | undefined {
  return MIDDLEWARE_TAGS.get(mw) ?? (mw as { __hyperTag?: string }).__hyperTag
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
