/**
 * Middleware — with input, output access, and mapInput.
 *
 * Signature:
 *   ({ ctx, input, next, mapInput }) => Promise<Response>
 *
 * `next(transformedInput?)` runs the rest of the chain (or the handler)
 * and returns the output. Middleware can inspect / transform / short-
 * circuit the response.
 */

import { isThenable } from "./standard-schema.ts"
import type { AppContext, HandlerReturn, HttpMethod, Route } from "./types.ts"

export interface MiddlewareArgs<C = AppContext, I = unknown> {
  readonly ctx: C
  /** Input resolved from `params`/`query`/`body`/`headers`. */
  readonly input: I
  /** The actual Request. */
  readonly req: Request
  /** Current route path (inc. matched params). */
  readonly path: string
  /** Invoke the rest of the chain + handler; optionally mapInput. */
  readonly next: (mapped?: I) => Promise<HandlerReturn> | HandlerReturn
  /** Matched params for mapping convenience. */
  readonly params: Record<string, string>
}

export type Middleware<C = AppContext, I = unknown> = (
  args: MiddlewareArgs<C, I>,
) => Promise<HandlerReturn> | HandlerReturn

// Lifecycle factories --------------------------------------------------------
// Sync-first: avoid Promise allocation + microtask hops when hooks & handlers
// complete synchronously, while preserving full async support via `isThenable`.

export function onStart<C = AppContext>(
  fn: (
    args: Pick<MiddlewareArgs<C, unknown>, "ctx" | "input" | "req" | "path" | "params">,
  ) => void | Promise<void>,
): Middleware<C, unknown> {
  return ({ ctx, input, next, req, path, params }) => {
    const r = fn({ ctx, input, req, path, params })
    if (isThenable(r)) return r.then(() => next())
    return next()
  }
}

export function onSuccess<C = AppContext>(
  fn: (args: { ctx: C; output: HandlerReturn; req: Request }) => void | Promise<void>,
): Middleware<C, unknown> {
  return ({ ctx, next, req }) => {
    const output = next()
    if (isThenable<HandlerReturn>(output)) {
      return output.then((o) => {
        const r = fn({ ctx, output: o, req })
        return isThenable(r) ? r.then(() => o) : o
      })
    }
    const r = fn({ ctx, output, req })
    return isThenable(r) ? r.then(() => output) : output
  }
}

export function onError<C = AppContext>(
  fn: (args: { ctx: C; error: unknown; req: Request }) => void | Promise<void>,
): Middleware<C, unknown> {
  return ({ ctx, next, req }) => {
    try {
      const out = next()
      if (isThenable<HandlerReturn>(out)) {
        return out.then(undefined, (error: unknown) => {
          const r = fn({ ctx, error, req })
          if (isThenable(r)) {
            return r.then(() => {
              throw error
            })
          }
          throw error
        })
      }
      return out
    } catch (error) {
      const r = fn({ ctx, error, req })
      if (isThenable(r)) {
        return r.then(() => {
          throw error
        })
      }
      throw error
    }
  }
}

export function onFinish<C = AppContext>(
  fn: (args: {
    ctx: C
    output?: HandlerReturn
    error?: unknown
    req: Request
  }) => void | Promise<void>,
): Middleware<C, unknown> {
  return ({ ctx, next, req }) => {
    try {
      const out = next()
      if (isThenable<HandlerReturn>(out)) {
        return out.then(
          (output) => {
            const r = fn({ ctx, output, req })
            return isThenable(r) ? r.then(() => output) : output
          },
          (error: unknown) => {
            const r = fn({ ctx, error, req })
            if (isThenable(r)) {
              return r.then(() => {
                throw error
              })
            }
            throw error
          },
        )
      }
      const r = fn({ ctx, output: out, req })
      return isThenable(r) ? r.then(() => out) : out
    } catch (error) {
      const r = fn({ ctx, error, req })
      if (isThenable(r)) {
        return r.then(() => {
          throw error
        })
      }
      throw error
    }
  }
}

/**
 * Runner produced by `compileChain` — invokes the precompiled pipeline.
 */
export type ChainRunner = (
  args: Omit<MiddlewareArgs, "next">,
  base: () => Promise<HandlerReturn> | HandlerReturn,
) => Promise<HandlerReturn> | HandlerReturn

/**
 * Compile a route's middleware chain directly onto its handler function,
 * eliminating intermediate `{ ctx, input, req, path, params }` wrapper objects
 * and redundant `() => base()` closures on every request.
 *
 * Plain object literals are used for MiddlewareArgs so Bun 1.5 AOT emits a
 * single inline template allocation instead of a constructor call.
 */
export function compileRouteChain(
  middleware: readonly Middleware[],
  fn: (ctx: import("./types.ts").InternalHandlerCtx) => Promise<HandlerReturn> | HandlerReturn,
  path: string,
): (ictx: import("./types.ts").InternalHandlerCtx) => Promise<HandlerReturn> | HandlerReturn {
  const len = middleware.length
  if (len === 0) return fn
  const zeroArgBase = fn.length === 0
  const zeroArgFn = fn as unknown as () => Promise<HandlerReturn> | HandlerReturn

  if (len === 1) {
    const mw0 = middleware[0]!
    if (zeroArgBase) {
      return (ictx) =>
        mw0({
          ctx: ictx.ctx,
          input: ictx,
          req: ictx.req,
          path,
          params: ictx.params,
          next: zeroArgFn,
        })
    }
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

  if (len === 2) {
    const mw0 = middleware[0]!
    const mw1 = middleware[1]!
    if (zeroArgBase) {
      return (ictx) => {
        const ctx = ictx.ctx
        const req = ictx.req
        const params = ictx.params
        return mw0({
          ctx,
          input: ictx,
          req,
          path,
          params,
          next: (mapped?: unknown) =>
            mw1({
              ctx,
              input: mapped !== undefined ? mapped : ictx,
              req,
              path,
              params,
              next: zeroArgFn,
            }),
        })
      }
    }
    return (ictx) => {
      const ctx = ictx.ctx
      const req = ictx.req
      const params = ictx.params
      return mw0({
        ctx,
        input: ictx,
        req,
        path,
        params,
        next: (mapped?: unknown) =>
          mw1({
            ctx,
            input: mapped !== undefined ? mapped : ictx,
            req,
            path,
            params,
            next: () => fn(ictx),
          }),
      })
    }
  }

  type RouteStep = (
    ictx: import("./types.ts").InternalHandlerCtx,
    ctx: AppContext,
    req: Request,
    params: Record<string, string>,
    mapped: unknown,
  ) => Promise<HandlerReturn> | HandlerReturn

  let step: RouteStep = zeroArgBase ? () => zeroArgFn() : (ictx) => fn(ictx)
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

/** Name shown by `hyper security --check` and `hyper mcp --audit`. */
export function middlewareTag(mw: Middleware): string {
  return (mw as { __hyperTag?: string }).__hyperTag ?? (mw.name || "middleware")
}

/**
 * Wrap a finished route in more middleware, outside any it already has. A static
 * route becomes a normal one: Bun would serve its `Response` without running them.
 */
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

/**
 * Precompile a middleware chain into a specialized runner at route-build
 * time. Unrolls 0/1/2 middleware chains so common routes avoid mutable
 * index closures and array lookups.
 */
export function compileChain(middleware: readonly Middleware[]): ChainRunner {
  const len = middleware.length
  if (len === 0) {
    return (_args, base) => base()
  }
  if (len === 1) {
    const mw0 = middleware[0]!
    return (args, base) =>
      mw0({
        ctx: args.ctx,
        input: args.input,
        req: args.req,
        path: args.path,
        params: args.params,
        next: () => base(),
      })
  }
  if (len === 2) {
    const mw0 = middleware[0]!
    const mw1 = middleware[1]!
    return (args, base) =>
      mw0({
        ctx: args.ctx,
        input: args.input,
        req: args.req,
        path: args.path,
        params: args.params,
        next: (mapped?: unknown) =>
          mw1({
            ctx: args.ctx,
            input: mapped !== undefined ? mapped : args.input,
            req: args.req,
            path: args.path,
            params: args.params,
            next: () => base(),
          }),
      })
  }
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
