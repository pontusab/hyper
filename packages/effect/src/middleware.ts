/**
 * Effect-native middleware for Hyper.
 *
 * `effectMiddleware(fn)` creates middleware written with `Effect.gen` /
 * `Effect`. When mounted on an `EffectHyper` app or `effectRoute`, consecutive
 * Effect middlewares compose directly with the route's Effect handler inside
 * a SINGLE fiber:
 *
 *   const requireAuth = effectMiddleware(({ req, next }) =>
 *     Effect.gen(function* () {
 *       const auth = yield* AuthService
 *       const user = yield* auth.verify(req.headers.get("authorization"))
 *       return yield* next().pipe(Effect.provideService(CurrentUser, user))
 *     }),
 *   )
 *
 * Services provided via `Effect.provideService` inside the middleware flow
 * directly into downstream Effect middlewares and handlers, typed errors
 * short-circuit cleanly, and `Effect.withSpan` / `Effect.timeout` /
 * `Effect.retry` wrap the downstream Effect natively.
 */

import {
  type AppContext,
  type HandlerReturn,
  type InternalHandlerCtx,
  type Middleware,
  type MiddlewareArgs,
  isThenable,
} from "@hyper/core"
import { Effect } from "effect"
import { EffectRuntimeHolder, type RunEffectOptions, runEffectFast } from "./runtime.ts"
import type { HyperRequestServices } from "./services.ts"

/** Symbol tagging a Hyper `Middleware` that carries an Effect-native runner. */
export const EFFECT_MIDDLEWARE_BRAND: unique symbol = Symbol.for(
  "@hyper/effect/Middleware",
) as unknown as typeof EFFECT_MIDDLEWARE_BRAND

/** Arguments passed to an `effectMiddleware` function. */
export interface EffectMiddlewareArgs<C = AppContext, I = unknown> {
  readonly ctx: C
  readonly input: I
  readonly req: Request
  readonly path: string
  readonly params: Record<string, string>
  /**
   * Invoke the rest of the pipeline as an `Effect`.
   * Wrap with `Effect.provideService(...)`, `Effect.withSpan(...)`,
   * `Effect.catchTag(...)`, etc. to transform downstream execution natively.
   */
  readonly next: (mapped?: I) => Effect.Effect<HandlerReturn, unknown, never>
}

/** Function signature accepted by `effectMiddleware`. */
export type EffectMiddlewareFn<C = AppContext, I = unknown, E = unknown, R = never> = (
  args: EffectMiddlewareArgs<C, I>,
) => Effect.Effect<HandlerReturn, E, R>

/**
 * A Hyper `Middleware` carrying its native Effect composition function and
 * phantom service metadata (`RReq` required from the app runtime, `RProvides`
 * provided to downstream handlers).
 */
export interface EffectMiddleware<
  C = AppContext,
  I = unknown,
  RReq = never,
  RProvides = never,
> extends Middleware<C, I> {
  readonly [EFFECT_MIDDLEWARE_BRAND]: EffectMiddlewareFn<C, I, unknown, unknown>
  readonly __effectMiddleware?: {
    readonly req: RReq
    readonly provides: RProvides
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

/**
 * Define Effect-native middleware.
 *
 * Optionally specify `RProvides` via the generic parameter when the middleware
 * supplies a request-scoped service (e.g. `CurrentUser`) to downstream
 * handlers via `Effect.provideService`:
 *
 *   const withUser = effectMiddleware<AuthService, CurrentUser>(({ req, next }) =>
 *     Effect.gen(function* () {
 *       const auth = yield* AuthService
 *       const user = yield* auth.verify(req.headers.get("authorization"))
 *       return yield* next().pipe(Effect.provideService(CurrentUser, user))
 *     }),
 *   )
 */
export function effectMiddleware<
  RReq = never,
  RProvides = never,
  C = AppContext,
  I = unknown,
  E = unknown,
>(
  fn: EffectMiddlewareFn<C, I, E, RReq | HyperRequestServices>,
  fallbackOpts?: RunEffectOptions,
): EffectMiddleware<C, I, Exclude<RReq, HyperRequestServices>, RProvides> {
  // Fallback plain-Hyper Middleware wrapper when mounted directly onto a
  // non-Effect route (when mounted on EffectHyper / effectRoute, the
  // EFFECT_MIDDLEWARE_BRAND fn is composed natively inside the same fiber).
  const mw: Middleware<C, I> = (args: MiddlewareArgs<C, I>) => {
    const eff = fn({
      ctx: args.ctx,
      input: args.input,
      req: args.req,
      path: args.path,
      params: args.params,
      next: (mapped?: I) =>
        Effect.suspend(() => {
          try {
            return liftToEffect(args.next(mapped))
          } catch (e) {
            return Effect.fail(e)
          }
        }) as Effect.Effect<HandlerReturn, unknown, never>,
    })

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

    return runEffectFast(
      eff as Effect.Effect<HandlerReturn, unknown, unknown>,
      DEFAULT_FALLBACK_HOLDER,
      ictx,
      { routePath: args.path, ...fallbackOpts },
    )
  }

  ;(mw as unknown as Record<PropertyKey, unknown>)[EFFECT_MIDDLEWARE_BRAND] = fn
  ;(mw as unknown as { __hyperTag?: string }).__hyperTag = fn.name || "effectMiddleware"

  return mw as unknown as EffectMiddleware<C, I, Exclude<RReq, HyperRequestServices>, RProvides>
}

/**
 * Compose an ordered list of Effect middlewares around a base handler
 * returning `Effect | HandlerReturn | Promise<HandlerReturn>`, producing a
 * single Effect-returning handler executed in one fiber.
 */
export function composeEffectMiddlewares(
  middlewares: readonly EffectMiddleware[],
  baseHandler: (ictx: InternalHandlerCtx) => unknown,
  path: string,
): (ictx: InternalHandlerCtx) => Effect.Effect<HandlerReturn, unknown, unknown> {
  const fns = middlewares.map((m) => m[EFFECT_MIDDLEWARE_BRAND])
  const len = fns.length
  return (ictx: InternalHandlerCtx): Effect.Effect<HandlerReturn, unknown, unknown> => {
    const dispatch = (
      index: number,
      currentInput: unknown,
    ): Effect.Effect<HandlerReturn, unknown, unknown> => {
      if (index >= len) {
        return Effect.suspend(() => {
          try {
            return liftToEffect(baseHandler(ictx))
          } catch (e) {
            return Effect.fail(e)
          }
        })
      }
      const fn = fns[index]!
      return fn({
        ctx: ictx.ctx,
        input: currentInput,
        req: ictx.req,
        path,
        params: ictx.params,
        next: (mapped?: unknown) =>
          dispatch(index + 1, mapped !== undefined ? mapped : currentInput) as Effect.Effect<
            HandlerReturn,
            unknown,
            never
          >,
      })
    }
    return dispatch(0, ictx)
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
