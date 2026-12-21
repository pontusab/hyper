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

import type { AppContext, HandlerReturn } from "./types.ts"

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

export function onStart<C = AppContext>(
  fn: (
    args: Pick<MiddlewareArgs<C, unknown>, "ctx" | "input" | "req" | "path" | "params">,
  ) => void | Promise<void>,
): Middleware<C, unknown> {
  return async ({ ctx, input, next, req, path, params }) => {
    await fn({ ctx, input, req, path, params })
    return next()
  }
}

export function onSuccess<C = AppContext>(
  fn: (args: { ctx: C; output: HandlerReturn; req: Request }) => void | Promise<void>,
): Middleware<C, unknown> {
  return async ({ ctx, next, req }) => {
    const output = await next()
    await fn({ ctx, output, req })
    return output
  }
}

export function onError<C = AppContext>(
  fn: (args: { ctx: C; error: unknown; req: Request }) => void | Promise<void>,
): Middleware<C, unknown> {
  return async ({ ctx, next, req }) => {
    try {
      return await next()
    } catch (error) {
      await fn({ ctx, error, req })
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
  return async ({ ctx, next, req }) => {
    try {
      const output = await next()
      await fn({ ctx, output, req })
      return output
    } catch (error) {
      await fn({ ctx, error, req })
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

  const mws = middleware.slice()
  return (ictx) => {
    const ctx = ictx.ctx
    const req = ictx.req
    const params = ictx.params
    let i = 0
    const dispatch = (mapped?: unknown): Promise<HandlerReturn> | HandlerReturn => {
      if (i >= mws.length) return zeroArgBase ? zeroArgFn() : fn(ictx)
      const mw = mws[i++]!
      return mw({
        ctx,
        input: mapped !== undefined ? mapped : ictx,
        req,
        path,
        params,
        next: dispatch,
      })
    }
    return dispatch()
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
  const mws = middleware.slice()
  return (args, base) => {
    let i = 0
    const dispatch = (mapped?: unknown): Promise<HandlerReturn> | HandlerReturn => {
      if (i >= mws.length) return base()
      const mw = mws[i++]!
      return mw({
        ctx: args.ctx,
        input: mapped !== undefined ? mapped : args.input,
        req: args.req,
        path: args.path,
        params: args.params,
        next: dispatch,
      })
    }
    return dispatch()
  }
}
