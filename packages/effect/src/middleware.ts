/** Effect-native middleware (`effectMiddleware`) and zero-generic context providers (`effectProvide`). */

import {
  type AppContext,
  type HandlerReturn,
  type InternalHandlerCtx,
  type Middleware,
  type MiddlewareArgs,
  isThenable,
} from "@hyper/core"
import { type Context, Effect } from "effect"
import { EffectRuntimeHolder, type RunEffectOptions, runEffectFast } from "./runtime.ts"
import type { HyperRequestServices } from "./services.ts"

/** Symbol tagging a Hyper `Middleware` that carries an Effect-native runner. */
export const EFFECT_MIDDLEWARE_BRAND: unique symbol = Symbol.for(
  "@hyper/effect/Middleware",
) as unknown as typeof EFFECT_MIDDLEWARE_BRAND

const GeneratorFunctionCtor = Object.getPrototypeOf(function* () {}).constructor

/** Runtime guard for native `function*` generator functions. */
export function isGeneratorFunction(
  u: unknown,
): u is (...args: readonly any[]) => Generator<any, any, any> {
  return typeof u === "function" && u instanceof GeneratorFunctionCtor
}

/** Arguments passed to an `effectMiddleware` function. */
export interface EffectMiddlewareArgs<C = AppContext, I = unknown> {
  readonly ctx: C
  readonly input: I
  readonly req: Request
  readonly url: URL
  readonly path: string
  readonly params: Record<string, string>
  readonly cookies: () => Bun.CookieMap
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
  readonly cookies: () => Bun.CookieMap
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

/** Lift a Hyper handler return (`Effect | Promise | value`) into an `Effect`. */
export function liftToEffect(value: unknown): Effect.Effect<HandlerReturn, unknown, unknown> {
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

const DEFAULT_FALLBACK_HOLDER = new EffectRuntimeHolder<never>()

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
  const normalizedFn: (
    args: EffectMiddlewareArgs<C, I>,
  ) => Effect.Effect<HandlerReturn, unknown, unknown> = isGeneratorFunction(fn)
    ? (Effect.fnUntraced(fn) as unknown as (
        args: EffectMiddlewareArgs<C, I>,
      ) => Effect.Effect<HandlerReturn, unknown, unknown>)
    : (fn as (args: EffectMiddlewareArgs<C, I>) => Effect.Effect<HandlerReturn, unknown, unknown>)

  // Fallback wrapper when mounted directly onto a plain Hyper route.
  const mw: Middleware<C, I> = (args: MiddlewareArgs<C, I>) => {
    const ictx: InternalHandlerCtx = isInternalHandlerCtx(args.input)
      ? args.input
      : {
          req: args.req,
          get url() {
            return new URL(args.req.url)
          },
          params: args.params,
          query: undefined,
          headers: undefined,
          body: undefined,
          ctx: args.ctx as unknown as AppContext,
          cookies: () => new Bun.CookieMap(args.req.headers.get("cookie") ?? ""),
          responseHeaders: new Headers(),
        }

    const eff = normalizedFn({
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

    return runEffectFast(eff, DEFAULT_FALLBACK_HOLDER, ictx, {
      routePath: args.path,
      ...fallbackOpts,
    })
  }

  ;(mw as unknown as Record<PropertyKey, unknown>)[EFFECT_MIDDLEWARE_BRAND] = normalizedFn
  ;(mw as unknown as { __hyperTag?: string }).__hyperTag = fn.name || "effectMiddleware"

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
  const resolveValue: (args: EffectProvideArgs<C, In>) => Effect.Effect<S, unknown, unknown> =
    isGeneratorFunction(fn)
      ? (Effect.fnUntraced(fn) as unknown as (
          args: EffectProvideArgs<C, In>,
        ) => Effect.Effect<S, unknown, unknown>)
      : (fn as (args: EffectProvideArgs<C, In>) => Effect.Effect<S, unknown, unknown>)

  return effectMiddleware<unknown, I, C, In, unknown>(
    (args) =>
      Effect.flatMap(resolveValue(args), (value) =>
        Effect.provideService(args.next(), service, value),
      ),
    fallbackOpts,
  )
}

/** Compose Effect middlewares around a base handler in a single Effect fiber. */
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
        dispatch(ictx, index + 1, mapped !== undefined ? mapped : currentInput) as Effect.Effect<
          HandlerReturn,
          unknown,
          never
        >,
    })
  }

  return (ictx: InternalHandlerCtx) => dispatch(ictx, 0, ictx)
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
