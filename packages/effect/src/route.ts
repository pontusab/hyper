/**
 * Per-route Effect primitives:
 *
 *  - `effectHandler(fn, opts?)` — opt-in wrapper for a single Hyper route
 *    handler (accepts `function*` generators or `Effect`-returning functions).
 *  - `effectRoute` — Effect-native fluent route builder mirroring `@hyper/core`'s
 *    `route.get(...)`, accepting raw Effect `Schema` or `StandardSchemaV1`,
 *    Effect middleware, `.provide(layer)`, and `.catchTag(...)`.
 */

import {
  type AppContext,
  type BunFileLike,
  type CallableRoute,
  type HandlerCtx,
  type HandlerReturn,
  type HttpMethod,
  type InternalHandlerCtx,
  type Middleware,
  type PathParams,
  type Route,
  RouteBuilder,
  type RouteExample,
  type RouteMeta,
  type StandardSchemaV1,
} from "@hyper/core"
import { Context, Effect, Layer, type ManagedRuntime } from "effect"
import type { EffectErrorMap, EffectErrorMapper, EffectErrorResult } from "./errors.ts"
import {
  type EffectMiddleware,
  composeEffectMiddlewares,
  isEffectMiddleware,
  isGeneratorFunction,
} from "./middleware.ts"
import {
  ACTIVE_EFFECT_ENV,
  type ActiveEffectEnv,
  EffectRuntimeHolder,
  type RunEffectOptions,
  runEffectFast,
} from "./runtime.ts"
import {
  type EffectOrStandardSchema,
  type InferEffectOrStandard,
  toStandardSchema,
} from "./schema.ts"
import type { HyperRequestServices } from "./services.ts"

/**
 * Plain Hyper return value that excludes `Effect` and `Generator` values so
 * unprovided Effect requirements (`R`) cannot silently widen to `object`.
 */
export type NonEffectHandlerReturn =
  | Response
  | BunFileLike
  | (object & {
      readonly [Effect.TypeId]?: never
      readonly [Symbol.iterator]?: never
    })
  | string
  | number
  | boolean
  | null
  | ReadableStream
  | AsyncIterable<string | Uint8Array>
  | undefined

/** Native `function*` generator return accepted by Effect route handlers. */
export type EffectGeneratorReturn<R = never, E = unknown, A = NonEffectHandlerReturn> = Generator<
  // biome-ignore lint/suspicious/noExplicitAny: Effect v4 yieldable generator protocol
  Effect.Effect<any, E, R | HyperRequestServices>,
  A,
  // biome-ignore lint/suspicious/noExplicitAny: Effect v4 generator next type
  any
>

/** Return type accepted by Effect-aware Hyper route handlers (`Effect`, `function*`, or plain). */
export type EffectHandlerReturn<R = never> =
  | Effect.Effect<NonEffectHandlerReturn, unknown, R | HyperRequestServices>
  | EffectGeneratorReturn<R, unknown, NonEffectHandlerReturn>
  | NonEffectHandlerReturn
  | Promise<NonEffectHandlerReturn>

/** Extract the typed error channel `E` from any handler return (`Effect`, `function*`, or plain). */
export type ExtractHandlerError<Ret> =
  // biome-ignore lint/suspicious/noExplicitAny: infer E from Effect return
  Ret extends Effect.Effect<any, infer E, any>
    ? E
    : // biome-ignore lint/suspicious/noExplicitAny: infer E from yielded Effect union
      Ret extends Generator<infer Eff, any, any>
      ? [Eff] extends [never]
        ? never
        : // biome-ignore lint/suspicious/noExplicitAny: distribute across yielded Effects
          Eff extends Effect.Effect<any, infer E, any>
          ? E
          : never
      : never

/** Options for `effectHandler(...)`. */
export interface EffectHandlerOptions<R = never, E = unknown> extends RunEffectOptions {
  readonly layer?: Layer.Layer<R, E, never> | undefined
  readonly runtime?: ManagedRuntime.ManagedRuntime<R, E> | undefined
}

/**
 * Wrap a single Effect route handler (`function*` generator or `Effect`-returning
 * function) as a standard Hyper route handler. Ideal for adopting Effect
 * incrementally on individual routes with zero app-wide plugin overhead.
 *
 *   app.get("/users/:id", effectHandler(function* ({ params }) {
 *     const db = yield* Database
 *     return yield* db.find(params.id)
 *   }, { layer: DatabaseLive, errors: { UserNotFound: 404 } }))
 */
export function effectHandler<
  // biome-ignore lint/suspicious/noExplicitAny: polymorphic route context
  Ctx extends HandlerCtx<any, any, any, any, any> = HandlerCtx,
  R = never,
  ELayer = never,
>(
  fn: (
    ctx: Ctx,
  ) =>
    | Effect.Effect<HandlerReturn, unknown, R | HyperRequestServices>
    | EffectGeneratorReturn<R, unknown, HandlerReturn>,
  opts: EffectHandlerOptions<R, ELayer> = {},
): (ctx: Ctx) => HandlerReturn | Promise<HandlerReturn> {
  const holder = new EffectRuntimeHolder<R>({
    ...(opts.runtime !== undefined && { runtime: opts.runtime }),
    ...(opts.layer !== undefined && { layer: opts.layer }),
  })
  const normalized: (ctx: Ctx) => Effect.Effect<HandlerReturn, unknown, unknown> =
    isGeneratorFunction(fn)
      ? (Effect.fnUntraced(fn) as unknown as (
          ctx: Ctx,
        ) => Effect.Effect<HandlerReturn, unknown, unknown>)
      : (fn as (ctx: Ctx) => Effect.Effect<HandlerReturn, unknown, unknown>)

  return (ctx: Ctx): HandlerReturn | Promise<HandlerReturn> => {
    const eff = normalized(ctx)
    return runEffectFast(eff, holder, ctx as unknown as InternalHandlerCtx, opts)
  }
}

interface EffectRouteBuilderState<R> {
  readonly params?: StandardSchemaV1 | undefined
  readonly query?: StandardSchemaV1 | undefined
  readonly body?: StandardSchemaV1 | undefined
  readonly headers?: StandardSchemaV1 | undefined
  readonly meta: RouteMeta
  readonly plainMiddleware: readonly Middleware[]
  readonly effectMiddleware: readonly EffectMiddleware[]
  readonly throws?: Record<number, StandardSchemaV1> | undefined
  readonly errors?: Record<string, StandardSchemaV1> | undefined
  readonly layer?: Layer.Layer<R, unknown, never> | undefined
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous error mappers
  readonly errorMap: Record<string, EffectErrorMapper<any>>
  readonly onError?:
    ((error: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined) | undefined
  readonly onDefect?:
    ((defect: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined) | undefined
  readonly trace?: boolean | undefined
  readonly provideRequestContext?: boolean | undefined
  readonly interruptOnAbort?: boolean | undefined
}

/**
 * Effect-native fluent route builder mirroring `@hyper/core`'s `RouteBuilder`.
 *
 * Accepts both raw Effect `Schema` and `StandardSchemaV1` in `.params()`,
 * `.query()`, `.body()`, `.headers()`, supports `.provide(layer)` /
 * `.provideService(tag, impl)` / `.catchTag(tag, mapper)`, accepts `function*`
 * generator handlers, and compiles to a standard Hyper `CallableRoute`.
 */
export class EffectRouteBuilder<
  M extends HttpMethod = HttpMethod,
  Params = unknown,
  Query = unknown,
  Body = unknown,
  HeadersT = unknown,
  R = never,
> {
  readonly #method: M
  readonly #path: string
  readonly #state: EffectRouteBuilderState<R>

  constructor(
    method: M,
    path: string,
    state: EffectRouteBuilderState<R> = {
      meta: {},
      plainMiddleware: [],
      effectMiddleware: [],
      errorMap: {},
    },
  ) {
    this.#method = method
    this.#path = path
    this.#state = state
  }

  params<S extends EffectOrStandardSchema>(
    schema: S,
  ): EffectRouteBuilder<M, InferEffectOrStandard<S, Params>, Query, Body, HeadersT, R> {
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      params: toStandardSchema(schema),
    })
  }

  query<S extends EffectOrStandardSchema>(
    schema: S,
  ): EffectRouteBuilder<M, Params, InferEffectOrStandard<S, Query>, Body, HeadersT, R> {
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      query: toStandardSchema(schema),
    })
  }

  body<S extends EffectOrStandardSchema>(
    schema: S,
  ): EffectRouteBuilder<M, Params, Query, InferEffectOrStandard<S, Body>, HeadersT, R> {
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      body: toStandardSchema(schema),
    })
  }

  headers<S extends EffectOrStandardSchema>(
    schema: S,
  ): EffectRouteBuilder<M, Params, Query, Body, InferEffectOrStandard<S, HeadersT>, R> {
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      headers: toStandardSchema(schema),
    })
  }

  meta(meta: RouteMeta): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R> {
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      meta: { ...this.#state.meta, ...meta },
    })
  }

  example(ex: RouteExample): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R> {
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      meta: { ...this.#state.meta, examples: [...(this.#state.meta.examples ?? []), ex] },
    })
  }

  timeout(ms: number): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R> {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error(
        `effectRoute.timeout(${ms}): must be a non-negative finite number of milliseconds`,
      )
    }
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      meta: { ...this.#state.meta, timeoutMs: ms },
    })
  }

  throws(
    map: Record<number, EffectOrStandardSchema>,
  ): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R> {
    const converted: Record<number, StandardSchemaV1> = { ...(this.#state.throws ?? {}) }
    for (const [k, v] of Object.entries(map)) {
      converted[Number(k)] = toStandardSchema(v)
    }
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      throws: converted,
    })
  }

  errors(
    map: Record<string, EffectOrStandardSchema>,
  ): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R> {
    const converted: Record<string, StandardSchemaV1> = { ...(this.#state.errors ?? {}) }
    for (const [k, v] of Object.entries(map)) {
      converted[k] = toStandardSchema(v)
    }
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      errors: converted,
    })
  }

  /**
   * Declare Effect services (`RReq`) that will be provided by the parent app's
   * `effectPlugin({ layer })` when this standalone route is mounted.
   */
  require<RReq>(): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R | RReq> {
    return this as unknown as EffectRouteBuilder<M, Params, Query, Body, HeadersT, R | RReq>
  }

  /** Provide a Layer to this route, widening its available Effect services `R`. */
  provide<ROut, EOut, RIn extends R>(
    layer: Layer.Layer<ROut, EOut, RIn>,
  ): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R | ROut> {
    const current = (this.#state.layer ?? Layer.empty) as Layer.Layer<R, unknown, never>
    const combined = Layer.provideMerge(
      layer as unknown as Layer.Layer<ROut, unknown, R>,
      current,
    ) as unknown as Layer.Layer<R | ROut, unknown, never>
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...(this.#state as unknown as EffectRouteBuilderState<R | ROut>),
      layer: combined,
    })
  }

  /** Provide a single Effect `Context.Service` to this route. */
  provideService<I, S>(
    service: Context.Service<I, S>,
    impl: S,
  ): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R | I> {
    return this.provide(Layer.succeed(service, impl))
  }

  /** Map a tagged Effect error (`_tag === tag`) to an HTTP response / status / HyperError. */
  catchTag<const Tag extends string, E = unknown>(
    tag: Tag,
    mapper: EffectErrorMapper<E>,
  ): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R> {
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      errorMap: { ...this.#state.errorMap, [tag]: mapper },
    })
  }

  /** Map multiple tagged Effect errors at once (mirrors `Effect.catchTags`). */
  catchTags(map: EffectErrorMap): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R> {
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      errorMap: { ...this.#state.errorMap, ...map },
    })
  }

  /** Register a fallback Effect error mapper for this route. */
  catchError(
    mapper: (error: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined,
  ): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R> {
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      onError: mapper,
    })
  }

  /** Register a defect mapper for this route. */
  catchDefect(
    mapper: (defect: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined,
  ): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R> {
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      onDefect: mapper,
    })
  }

  /** Enable `Effect.withSpan` tracing for this route. */
  trace(enabled = true): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R> {
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      trace: enabled,
    })
  }

  /** Attach middleware (plain Hyper middleware, `effectMiddleware`, or `effectProvide`). */
  use<RReq extends R | HyperRequestServices, RProvides = never, EMw = never>(
    mw: EffectMiddleware<AppContext, unknown, RReq, RProvides, EMw>,
  ): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R | RProvides>
  use(mw: Middleware): EffectRouteBuilder<M, Params, Query, Body, HeadersT, R>
  use(
    mw: Middleware | EffectMiddleware,
    // biome-ignore lint/suspicious/noExplicitAny: overload implementation
  ): EffectRouteBuilder<M, Params, Query, Body, HeadersT, any> {
    if (isEffectMiddleware(mw)) {
      return new EffectRouteBuilder(this.#method, this.#path, {
        ...this.#state,
        effectMiddleware: [...this.#state.effectMiddleware, mw],
      })
    }
    return new EffectRouteBuilder(this.#method, this.#path, {
      ...this.#state,
      plainMiddleware: [...this.#state.plainMiddleware, mw],
    })
  }

  /**
   * Close the builder with a `function*` generator, Effect-returning function,
   * direct Effect value, or plain Hyper handler.
   */
  handle(
    fnOrEffect:
      | ((ctx: HandlerCtx<Params, Query, Body, HeadersT>) => EffectHandlerReturn<R>)
      | Effect.Effect<HandlerReturn, unknown, R | HyperRequestServices>,
  ): CallableRoute<M, Params, Query, Body, HeadersT, HandlerReturn> {
    const fn: (ictx: InternalHandlerCtx) => unknown = Effect.isEffect(fnOrEffect)
      ? () => fnOrEffect
      : isGeneratorFunction(fnOrEffect)
        ? (Effect.fnUntraced(fnOrEffect) as unknown as (ictx: InternalHandlerCtx) => unknown)
        : (fnOrEffect as unknown as (ictx: InternalHandlerCtx) => unknown)

    const s = this.#state
    let rb: RouteBuilder = new RouteBuilder(this.#method, this.#path)
    if (s.params !== undefined) rb = rb.params(s.params)
    if (s.query !== undefined) rb = rb.query(s.query)
    if (s.body !== undefined) rb = rb.body(s.body)
    if (s.headers !== undefined) rb = rb.headers(s.headers)
    if (Object.keys(s.meta).length > 0) rb = rb.meta(s.meta)
    if (s.throws !== undefined) rb = rb.throws(s.throws)
    if (s.errors !== undefined) rb = rb.errors(s.errors)
    for (const mw of s.plainMiddleware) rb = rb.use(mw)

    const composedBase =
      s.effectMiddleware.length > 0
        ? composeEffectMiddlewares(s.effectMiddleware, fn, this.#path)
        : fn

    const hasOwnLayer = s.layer !== undefined
    const hasOwnErrors =
      Object.keys(s.errorMap).length > 0 || s.onError !== undefined || s.onDefect !== undefined
    const holder = hasOwnLayer
      ? new EffectRuntimeHolder<R>({ layer: s.layer })
      : new EffectRuntimeHolder<never>()
    const runOpts: RunEffectOptions = {
      ...(Object.keys(s.errorMap).length > 0 && { errors: s.errorMap as EffectErrorMap }),
      ...(s.onError !== undefined && { onError: s.onError }),
      ...(s.onDefect !== undefined && { onDefect: s.onDefect }),
      ...(s.trace !== undefined && { trace: s.trace }),
      ...(s.provideRequestContext !== undefined && {
        provideRequestContext: s.provideRequestContext,
      }),
      ...(s.interruptOnAbort !== undefined && { interruptOnAbort: s.interruptOnAbort }),
      routePath: this.#path,
    }

    const wrapped = (ictx: HandlerCtx): HandlerReturn | Promise<HandlerReturn> => {
      const out = composedBase(ictx as unknown as InternalHandlerCtx)
      if (Effect.isEffect(out)) {
        const activeEnv =
          !hasOwnLayer && !hasOwnErrors
            ? ((ictx as unknown as Record<PropertyKey, unknown>)[ACTIVE_EFFECT_ENV] as
                ActiveEffectEnv | undefined)
            : undefined
        return runEffectFast(
          out as Effect.Effect<HandlerReturn, unknown, unknown>,
          activeEnv?.holder ?? holder,
          ictx as unknown as InternalHandlerCtx,
          activeEnv?.opts ?? runOpts,
        )
      }
      return out as HandlerReturn | Promise<HandlerReturn>
    }

    if (!hasOwnLayer && !hasOwnErrors) {
      ;(wrapped as unknown as Record<PropertyKey, unknown>)[RAW_EFFECT_HANDLER] = composedBase
    }

    return rb.handle(wrapped) as unknown as CallableRoute<
      M,
      Params,
      Query,
      Body,
      HeadersT,
      HandlerReturn
    >
  }
}

/** Internal symbol carrying the unwrapped Effect handler before plugin binding. */
export const RAW_EFFECT_HANDLER: unique symbol = Symbol.for(
  "@hyper/effect/RawHandler",
) as unknown as typeof RAW_EFFECT_HANDLER

/**
 * Effect-native `route` factory — mirrors `@hyper/core`'s `route`.
 */
export const effectRoute: {
  readonly get: <P extends string>(path: P) => EffectRouteBuilder<"GET", PathParams<P>>
  readonly post: <P extends string>(path: P) => EffectRouteBuilder<"POST", PathParams<P>>
  readonly put: <P extends string>(path: P) => EffectRouteBuilder<"PUT", PathParams<P>>
  readonly patch: <P extends string>(path: P) => EffectRouteBuilder<"PATCH", PathParams<P>>
  readonly delete: <P extends string>(path: P) => EffectRouteBuilder<"DELETE", PathParams<P>>
  readonly head: <P extends string>(path: P) => EffectRouteBuilder<"HEAD", PathParams<P>>
  readonly options: <P extends string>(path: P) => EffectRouteBuilder<"OPTIONS", PathParams<P>>
  readonly lazy: <R extends Route>(loader: () => Promise<{ default: R } | R>) => Promise<R>
} = {
  get: <P extends string>(path: P) => new EffectRouteBuilder<"GET", PathParams<P>>("GET", path),
  post: <P extends string>(path: P) => new EffectRouteBuilder<"POST", PathParams<P>>("POST", path),
  put: <P extends string>(path: P) => new EffectRouteBuilder<"PUT", PathParams<P>>("PUT", path),
  patch: <P extends string>(path: P) =>
    new EffectRouteBuilder<"PATCH", PathParams<P>>("PATCH", path),
  delete: <P extends string>(path: P) =>
    new EffectRouteBuilder<"DELETE", PathParams<P>>("DELETE", path),
  head: <P extends string>(path: P) => new EffectRouteBuilder<"HEAD", PathParams<P>>("HEAD", path),
  options: <P extends string>(path: P) =>
    new EffectRouteBuilder<"OPTIONS", PathParams<P>>("OPTIONS", path),
  lazy: async <R extends Route>(loader: () => Promise<{ default: R } | R>): Promise<R> => {
    const mod = await loader()
    if (mod && typeof mod === "object" && "default" in mod) {
      return (mod as { default: R }).default
    }
    return mod as R
  },
}
