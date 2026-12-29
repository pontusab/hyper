/** Effect-native middleware (`effectMiddleware`), providers (`effectProvide`), and mixed-chain composition. */

import {
  type AppContext,
  type CookieMapLike,
  type HandlerReturn,
  type HttpMethod,
  type InternalHandlerCtx,
  type Middleware,
  type MiddlewareArgs,
  type Route,
  platform,
  type RouteHandler,
  applyMiddleware,
  isThenable,
  middlewareTag,
  tagMiddleware,
} from "@hyper/core"
import { type Context, Effect } from "effect"
import {
  type EffectRouteMeta,
  type RunEffectOptions,
  getActiveEffectEnv,
  getActiveFiberContext,
  getEffectRouteMeta,
  getEmptyRuntimeHolder,
  mergeRunOpts,
  restoreActiveFiberContext,
  runEffectFast,
  runEffectWithContext,
  setActiveFiberContext,
} from "./runtime.ts"
import type { HyperRequestServices } from "./services.ts"

/** Symbol tagging a Hyper `Middleware` that carries an Effect-native runner. */
export const EFFECT_MIDDLEWARE_BRAND: unique symbol = Symbol.for("@hyper/effect/Middleware")

type AnyCtor = abstract new (...args: never[]) => unknown

let generatorFunctionCtor: AnyCtor | undefined

/** Runtime guard for native `function*` generator functions. */
export function isGeneratorFunction(
  u: unknown,
): u is (...args: readonly any[]) => Generator<any, any, any> {
  if (typeof u !== "function") return false
  generatorFunctionCtor ??= Object.getPrototypeOf(function* () {}).constructor as AnyCtor
  return u instanceof generatorFunctionCtor
}

/** Normalize a direct `Effect`, native `function*` generator, or plain function into a callable function. */
export function normalizeEffectFn<Args extends readonly unknown[], Out>(
  fnOrEffect:
    | ((...args: Args) => Out | Generator<Effect.Effect<any, any, any>, any, any>)
    | Effect.Effect<any, any, any>,
): (...args: Args) => Out {
  if (Effect.isEffect(fnOrEffect)) {
    return () => fnOrEffect as unknown as Out
  }
  if (isGeneratorFunction(fnOrEffect)) {
    return Effect.fnUntraced(fnOrEffect) as unknown as (...args: Args) => Out
  }
  return fnOrEffect as (...args: Args) => Out
}

/** Arguments passed to an `effectMiddleware` function. */
export interface EffectMiddlewareArgs<C = AppContext, I = unknown> {
  readonly ctx: C
  readonly input: I
  readonly req: Request
  readonly url: URL
  readonly path: string
  readonly params: Record<string, string>
  readonly cookies: () => CookieMapLike
  /** Invoke the rest of the pipeline as an `Effect` inside the same fiber. */
  readonly next: (mapped?: I) => Effect.Effect<HandlerReturn, unknown, never>
}

/** Arguments passed to an `effectProvide(Tag, fn)` provider function. */
export interface EffectProvideArgs<C = AppContext, I = unknown> {
  readonly ctx: C
  readonly input: I
  readonly req: Request
  readonly url: URL
  readonly path: string
  readonly params: Record<string, string>
  readonly cookies: () => CookieMapLike
}

/** Function signature accepted by `effectMiddleware` (`Effect`-returning or `function*`). */
export type EffectMiddlewareFn<C = AppContext, I = unknown, E = unknown, R = never> = (
  args: EffectMiddlewareArgs<C, I>,
) => Effect.Effect<HandlerReturn, E, R> | Generator<Effect.Effect<any, E, R>, HandlerReturn, any>

/** Hyper `Middleware` carrying its single-fiber Effect runner and phantom `RReq` / `RProvides` / `E`. */
export interface EffectMiddleware<
  C = AppContext,
  I = unknown,
  RReq = never,
  RProvides = never,
  E = never,
> extends Middleware<C, I> {
  readonly [EFFECT_MIDDLEWARE_BRAND]: (
    args: EffectMiddlewareArgs<C, I>,
  ) => Effect.Effect<HandlerReturn, unknown, unknown>
  readonly __effectMiddleware?: {
    readonly req: RReq
    readonly provides: RProvides
    readonly error: E
  }
}

/** Narrowing guard for `EffectMiddleware`. */
export function isEffectMiddleware(u: unknown): u is EffectMiddleware {
  return (
    typeof u === "function" &&
    EFFECT_MIDDLEWARE_BRAND in u &&
    typeof (u as unknown as Record<PropertyKey, unknown>)[EFFECT_MIDDLEWARE_BRAND] === "function"
  )
}

function liftToEffect(value: unknown): Effect.Effect<HandlerReturn, unknown, unknown> {
  if (Effect.isEffect(value)) {
    return value as Effect.Effect<HandlerReturn, unknown, unknown>
  }
  if (isThenable<HandlerReturn>(value)) {
    return Effect.tryPromise({
      try: () => Promise.resolve(value),
      catch: (e) => e,
    })
  }
  return Effect.succeed(value as HandlerReturn)
}

/** Define Effect-native before/after middleware wrapping `next()` (`function*` or `Effect`-returning). */
export function effectMiddleware<
  RReq = never,
  RProvides = never,
  C = AppContext,
  I = unknown,
  E = unknown,
>(
  fn: EffectMiddlewareFn<C, I, E, RReq | HyperRequestServices>,
  fallbackOpts?: RunEffectOptions,
): EffectMiddleware<C, I, Exclude<RReq, HyperRequestServices>, RProvides, E> {
  const normalizedFn = normalizeEffectFn<
    [EffectMiddlewareArgs<C, I>],
    Effect.Effect<HandlerReturn, unknown, unknown>
  >(fn)

  // Fallback wrapper when mounted directly onto a plain Hyper route.
  const mw: Middleware<C, I> = (args: MiddlewareArgs<C, I>) => {
    const hasNativeCtx = isInternalHandlerCtx(args.input)
    let fallbackTasks: Array<() => void | Promise<unknown>> | null = null
    let fallbackFinalized = false
    let ictx: InternalHandlerCtx
    let needsFallbackFlush = false

    if (hasNativeCtx) {
      ictx = args.input
    } else {
      let cachedUrl: URL | undefined
      let cachedCookies: CookieMapLike | undefined
      let cachedResponseHeaders: Headers | undefined
      const liveDefer = args.defer
      needsFallbackFlush = liveDefer === undefined
      ictx = {
        req: args.req,
        get url() {
          return (cachedUrl ??= new URL(args.req.url))
        },
        params: args.params,
        query: undefined,
        headers: undefined,
        body: undefined,
        ctx: args.ctx as unknown as AppContext,
        cookies: () =>
          (cachedCookies ??= platform.createCookieMap(args.req.headers.get("cookie") ?? "")),
        get responseHeaders() {
          return (cachedResponseHeaders ??= new Headers())
        },
        get defer() {
          if (liveDefer !== undefined) return liveDefer
          return (task: () => void | Promise<unknown>) => {
            if (typeof task !== "function") throw new TypeError("defer() expects a function")
            if (fallbackFinalized) throw new Error("defer() called after response finalized")
            const list = (fallbackTasks ??= [])
            if (list.length >= 64) throw new Error("defer() limit exceeded (64)")
            list.push(task)
          }
        },
      }
    }

    const eff = Effect.suspend(() => {
      try {
        return normalizedFn({
          ctx: args.ctx,
          input: args.input,
          req: args.req,
          get url() {
            return ictx.url
          },
          path: args.path,
          params: args.params,
          cookies: () => ictx.cookies(),
          next: (mapped?: I) =>
            Effect.suspend(() => {
              try {
                return liftToEffect(args.next(mapped))
              } catch (e) {
                return Effect.fail(e)
              }
            }) as Effect.Effect<HandlerReturn, unknown, never>,
        })
      } catch (e) {
        return Effect.fail(e)
      }
    })

    const activeEnv = getActiveEffectEnv(ictx)
    const ownOpts: RunEffectOptions = {
      routePath: args.path,
      ...fallbackOpts,
    }
    const opts = activeEnv !== undefined ? mergeRunOpts(activeEnv.opts, ownOpts) : ownOpts
    const activeFiberCtx = getActiveFiberContext(ictx)
    if (!needsFallbackFlush) {
      return activeFiberCtx !== undefined
        ? runEffectWithContext(eff, activeFiberCtx, ictx, { ...opts, trace: false })
        : runEffectFast(eff, activeEnv?.holder ?? getEmptyRuntimeHolder(), ictx, opts)
    }

    const flushFallbackDeferred = (): void => {
      fallbackFinalized = true
      const tasks = fallbackTasks
      if (tasks === null || tasks.length === 0) return
      fallbackTasks = null
      queueMicrotask(async () => {
        for (let i = 0; i < tasks.length; i++) {
          try {
            await tasks[i]!()
          } catch (err) {
            console.error("hyper: deferred task failed", err)
          }
        }
      })
    }

    try {
      const out =
        activeFiberCtx !== undefined
          ? runEffectWithContext(eff, activeFiberCtx, ictx, { ...opts, trace: false })
          : runEffectFast(eff, activeEnv?.holder ?? getEmptyRuntimeHolder(), ictx, opts)
      if (out instanceof Promise) return out.finally(flushFallbackDeferred)
      flushFallbackDeferred()
      return out
    } catch (e) {
      flushFallbackDeferred()
      throw e
    }
  }

  ;(mw as unknown as Record<PropertyKey, unknown>)[EFFECT_MIDDLEWARE_BRAND] = normalizedFn
  tagMiddleware(mw, fn.name || "effectMiddleware")

  return mw as unknown as EffectMiddleware<C, I, Exclude<RReq, HyperRequestServices>, RProvides, E>
}

/**
 * Define a zero-generic, request-scoped service provider middleware.
 * Infers required services (`RReq`), typed errors (`E`), and provided tag (`I`).
 */
export function effectProvide<
  I,
  S,
  Eff extends Effect.Effect<any, any, any>,
  C = AppContext,
  In = unknown,
>(
  service: Context.Service<I, S>,
  fn: (args: EffectProvideArgs<C, In>) => Generator<Eff, S, any>,
  fallbackOpts?: RunEffectOptions,
): EffectMiddleware<
  C,
  In,
  Exclude<
    [Eff] extends [never] ? never : Eff extends Effect.Effect<any, any, infer R> ? R : never,
    HyperRequestServices
  >,
  I,
  [Eff] extends [never] ? never : Eff extends Effect.Effect<any, infer E, any> ? E : never
>
export function effectProvide<I, S, E = never, R = never, C = AppContext, In = unknown>(
  service: Context.Service<I, S>,
  fn: (args: EffectProvideArgs<C, In>) => Effect.Effect<S, E, R>,
  fallbackOpts?: RunEffectOptions,
): EffectMiddleware<C, In, Exclude<R, HyperRequestServices>, I, E>
export function effectProvide<I, S, C = AppContext, In = unknown>(
  service: Context.Service<I, S>,
  fn: (
    args: EffectProvideArgs<C, In>,
  ) => Effect.Effect<S, any, any> | Generator<Effect.Effect<any, any, any>, S, any>,
  fallbackOpts?: RunEffectOptions,
): EffectMiddleware<C, In, any, I, any> {
  const resolveValue = normalizeEffectFn<
    [EffectProvideArgs<C, In>],
    Effect.Effect<S, unknown, unknown>
  >(fn)

  const mw = effectMiddleware<unknown, I, C, In, unknown>(
    (args) =>
      Effect.flatMap(resolveValue(args), (value) =>
        Effect.provideService(args.next(), service, value),
      ),
    fallbackOpts,
  )
  const label =
    fn.name || (typeof service.key === "string" ? `effectProvide(${service.key})` : "effectProvide")
  tagMiddleware(mw, label)
  return mw
}

/** Compose Effect middlewares around a base handler in a single re-entrant Effect fiber. */
export function composeEffectMiddlewares(
  middlewares: readonly EffectMiddleware[],
  baseHandler: (ictx: InternalHandlerCtx) => unknown,
  path: string,
): (ictx: InternalHandlerCtx) => Effect.Effect<HandlerReturn, unknown, unknown> {
  const fns = middlewares.map((m) => m[EFFECT_MIDDLEWARE_BRAND])
  const len = fns.length

  function runLeaf(ictx: InternalHandlerCtx): Effect.Effect<HandlerReturn, unknown, unknown> {
    return Effect.suspend(() => {
      try {
        return liftToEffect(baseHandler(ictx))
      } catch (e) {
        return Effect.fail(e)
      }
    })
  }

  function dispatch(
    ictx: InternalHandlerCtx,
    index: number,
    currentInput: unknown,
  ): Effect.Effect<HandlerReturn, unknown, unknown> {
    if (index >= len) return runLeaf(ictx)
    const fn = fns[index]!
    return Effect.suspend(() => {
      try {
        return fn({
          ctx: ictx.ctx,
          input: currentInput,
          req: ictx.req,
          get url() {
            return ictx.url
          },
          path,
          params: ictx.params,
          cookies: () => ictx.cookies(),
          next: (mapped?: unknown) =>
            dispatch(
              ictx,
              index + 1,
              mapped !== undefined ? mapped : currentInput,
            ) as Effect.Effect<HandlerReturn, unknown, never>,
        })
      } catch (e) {
        return Effect.fail(e)
      }
    })
  }

  return (ictx: InternalHandlerCtx) => dispatch(ictx, 0, ictx)
}

function bridgeEffectContextToPlain(
  plainFn: (ictx: InternalHandlerCtx) => unknown,
): (ictx: InternalHandlerCtx) => Effect.Effect<HandlerReturn, unknown, unknown> {
  return (ictx) =>
    Effect.flatMap(Effect.context<never>(), (currentCtx) =>
      Effect.suspend(() => {
        const prev = getActiveFiberContext(ictx)
        setActiveFiberContext(ictx, currentCtx as Context.Context<unknown>)
        let result: unknown
        try {
          result = plainFn(ictx)
        } catch (e) {
          restoreActiveFiberContext(ictx, prev)
          return Effect.fail(e)
        }
        if (Effect.isEffect(result)) {
          return (result as Effect.Effect<HandlerReturn, unknown, unknown>).pipe(
            Effect.ensuring(Effect.sync(() => restoreActiveFiberContext(ictx, prev))),
          )
        }
        if (isThenable<HandlerReturn>(result)) {
          return Effect.tryPromise({
            try: () => Promise.resolve(result),
            catch: (e) => e,
          }).pipe(Effect.ensuring(Effect.sync(() => restoreActiveFiberContext(ictx, prev))))
        }
        restoreActiveFiberContext(ictx, prev)
        return Effect.succeed(result as HandlerReturn)
      }),
    )
}

function compilePlainSegment(
  plainMws: readonly Middleware[],
  inner: RouteHandler,
  path: string,
): RouteHandler {
  const fakeRoute: Route = {
    method: "GET",
    path,
    kind: "fn",
    meta: {},
    handler: inner,
  }
  return applyMiddleware(fakeRoute, plainMws, path).handler
}

type MiddlewareSegment =
  | { readonly kind: "effect"; readonly items: EffectMiddleware[] }
  | { readonly kind: "plain"; readonly items: Middleware[] }

function groupMiddlewareSegments(
  middlewares: readonly (Middleware | EffectMiddleware)[],
): MiddlewareSegment[] {
  const segments: MiddlewareSegment[] = []
  for (const mw of middlewares) {
    const kind = isEffectMiddleware(mw) ? "effect" : "plain"
    const last = segments[segments.length - 1]
    if (last !== undefined && last.kind === kind) {
      ;(last.items as unknown[]).push(mw)
    } else if (kind === "effect") {
      segments.push({ kind: "effect", items: [mw as EffectMiddleware] })
    } else {
      segments.push({ kind: "plain", items: [mw as Middleware] })
    }
  }
  return segments
}

/**
 * Wrap a `Route` with an ordered mix of plain `Middleware` and `EffectMiddleware`,
 * preserving exact registration order, single-fiber Effect segments, and `middlewareTags`.
 */
export function applyMixedMiddleware<M extends HttpMethod>(
  route: Route<M>,
  middleware: readonly (Middleware | EffectMiddleware)[],
  fullPath: string,
  wrapEffect: (
    fn: (ictx: InternalHandlerCtx) => unknown,
    path: string,
    inheritedMeta?: Pick<EffectRouteMeta, "scopedOpts" | "ownHolder">,
  ) => RouteHandler,
  outputPath: string = route.path,
): Route<M> {
  if (middleware.length === 0) {
    return route.path === outputPath ? route : { ...route, path: outputPath }
  }

  let hasEffect = false
  for (let i = 0; i < middleware.length; i++) {
    if (isEffectMiddleware(middleware[i])) {
      hasEffect = true
      break
    }
  }

  if (!hasEffect) {
    const wrapped = applyMiddleware(route, middleware as readonly Middleware[], fullPath)
    return wrapped.path === outputPath ? wrapped : { ...wrapped, path: outputPath }
  }

  const meta = route.kind === "static" ? undefined : getEffectRouteMeta(route.handler)
  const inheritedMeta: Pick<EffectRouteMeta, "scopedOpts" | "ownHolder"> | undefined =
    meta !== undefined && (meta.scopedOpts !== undefined || meta.ownHolder !== undefined)
      ? {
          ...(meta.scopedOpts !== undefined && { scopedOpts: meta.scopedOpts }),
          ...(meta.ownHolder !== undefined && { ownHolder: meta.ownHolder }),
        }
      : undefined

  let currentHandler: (ictx: InternalHandlerCtx) => unknown
  let currentIsRawEffect: boolean

  if (route.kind === "static" && route.staticResponse !== undefined) {
    const staticRes = route.staticResponse
    currentHandler = () => staticRes.clone()
    currentIsRawEffect = false
  } else if (meta !== undefined) {
    currentHandler = meta.rawHandler
    currentIsRawEffect = true
  } else {
    currentHandler = route.handler as (ictx: InternalHandlerCtx) => unknown
    currentIsRawEffect = false
  }

  const segments = groupMiddlewareSegments(middleware)
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!
    if (seg.kind === "effect") {
      const leaf = currentIsRawEffect ? currentHandler : bridgeEffectContextToPlain(currentHandler)
      currentHandler = composeEffectMiddlewares(seg.items, leaf, fullPath)
      currentIsRawEffect = true
    } else {
      const inner: RouteHandler = currentIsRawEffect
        ? wrapEffect(currentHandler, fullPath, inheritedMeta)
        : (currentHandler as RouteHandler)
      currentHandler = compilePlainSegment(seg.items, inner, fullPath)
      currentIsRawEffect = false
    }
  }

  const finalHandler: RouteHandler = currentIsRawEffect
    ? wrapEffect(currentHandler, fullPath, inheritedMeta)
    : (currentHandler as RouteHandler)

  const { staticResponse: _dropped, ...rest } = route
  return {
    ...rest,
    path: outputPath,
    kind: "fn",
    handler: finalHandler,
    middlewareTags: [...middleware.map(middlewareTag), ...(route.middlewareTags ?? [])],
  }
}

function isInternalHandlerCtx(u: unknown): u is InternalHandlerCtx {
  return (
    typeof u === "object" &&
    u !== null &&
    "req" in u &&
    "params" in u &&
    "ctx" in u &&
    "cookies" in u
  )
}
