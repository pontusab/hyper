/** `@hyper/effect` plugin & fluent `EffectHyper` builder with bottom-up `R` / `E` inference. */

import {
  type AppContext,
  type BunRoutes,
  type EnvConfigLike,
  HYPER_PLUGIN_EXTEND,
  type HandlerCtx,
  type HandlerReturn,
  type HttpMethod,
  Hyper,
  type HyperApp,
  type HyperBuilderLike,
  type HyperOptions,
  type HyperPlugin,
  type InternalHandlerCtx,
  type InvokeInput,
  type InvokeResult,
  type ListenOptions,
  type Middleware,
  type PathParams,
  type PlainRouter,
  type Route,
  type RouteMeta,
  type RouteOpts,
  type SecurityDefaults,
  type StandardSchemaV1,
  type TestOverrides,
  type UseArg,
  joinPaths,
} from "@hyper/core"
import type { Server } from "bun"
import { Context, Effect, Layer, type ManagedRuntime, type Scope } from "effect"
import type { EffectErrorMap, EffectErrorMapper, EffectErrorResult } from "./errors.ts"
import {
  type EffectMiddleware,
  composeEffectMiddlewares,
  isEffectMiddleware,
  isGeneratorFunction,
} from "./middleware.ts"
import {
  type ExtractHandlerError,
  type NonEffectHandlerReturn,
  RAW_EFFECT_HANDLER,
} from "./route.ts"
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

/** Per-route options accepted by `EffectHyper.<verb>(path, opts, handler)`. */
export interface EffectRouteOpts<
  P extends EffectOrStandardSchema | undefined = EffectOrStandardSchema | undefined,
  Q extends EffectOrStandardSchema | undefined = EffectOrStandardSchema | undefined,
  B extends EffectOrStandardSchema | undefined = EffectOrStandardSchema | undefined,
  H extends EffectOrStandardSchema | undefined = EffectOrStandardSchema | undefined,
> {
  readonly params?: P
  readonly query?: Q
  readonly body?: B
  readonly headers?: H
  readonly meta?: RouteMeta
  readonly use?: readonly (Middleware<any, any> | EffectMiddleware<any, any, any, any, any>)[]
  readonly throws?: Record<number, EffectOrStandardSchema>
  readonly errors?: Record<string, EffectOrStandardSchema>
}

/** Extract services provided (`RProvides`) by an `EffectMiddleware`. */
export type ExtractMiddlewareProvides<M> =
  M extends EffectMiddleware<any, any, any, infer P, any> ? P : never

/** Extract services required (`RReq`) by an `EffectMiddleware`. */
export type ExtractMiddlewareRequirements<M> =
  M extends EffectMiddleware<any, any, infer RReq, any, any> ? RReq : never

/** Extract typed errors (`E`) from an `EffectMiddleware`. */
export type ExtractMiddlewareError<M> =
  M extends EffectMiddleware<any, any, any, any, infer E> ? E : never

/** Services injected per-route via `opts.use: [effectMiddleware]`. */
export type RouteProvidedServices<Opts> = Opts extends {
  readonly use?: readonly (infer M)[] | undefined
}
  ? ExtractMiddlewareProvides<M>
  : never

/** Services required per-route via `opts.use: [effectMiddleware]`. */
export type RouteMiddlewareRequirements<Opts> = Opts extends {
  readonly use?: readonly (infer M)[] | undefined
}
  ? ExtractMiddlewareRequirements<M>
  : never

/** Typed errors emitted per-route via `opts.use: [effectMiddleware]`. */
export type RouteMiddlewareErrors<Opts> = Opts extends {
  readonly use?: readonly (infer M)[] | undefined
}
  ? ExtractMiddlewareError<M>
  : never

/** Any return value accepted by an `EffectHyper` route handler (`Effect`, `function*`, or plain). */
export type EffectAnyHandlerReturn =
  | Effect.Effect<NonEffectHandlerReturn, any, any>
  | Generator<Effect.Effect<any, any, any>, NonEffectHandlerReturn, any>
  | NonEffectHandlerReturn
  | Promise<NonEffectHandlerReturn>

/** Extract required services (`R`, excluding built-in request services) from any handler return. */
export type ExtractHandlerRequirements<Ret> = Exclude<
  Ret extends Effect.Effect<any, any, infer R>
    ? R
    : Ret extends Generator<infer Eff, any, any>
      ? [Eff] extends [never]
        ? never
        : Eff extends Effect.Effect<any, any, infer R>
          ? R
          : never
      : never,
  HyperRequestServices
>

/** Typed handler context derived from `Path`, `Opts`, and `Ctx`. */
export type EffectVerbCtx<
  Path extends string = string,
  Opts extends EffectRouteOpts | undefined = undefined,
  Ctx extends AppContext = AppContext,
> = HandlerCtx<
  Opts extends { params: infer P } ? InferEffectOrStandard<P, PathParams<Path>> : PathParams<Path>,
  Opts extends { query: infer Q } ? InferEffectOrStandard<Q, unknown> : unknown,
  Opts extends { body: infer B } ? InferEffectOrStandard<B, unknown> : unknown,
  Opts extends { headers: infer H } ? InferEffectOrStandard<H, unknown> : unknown,
  Ctx
>

/** Typed handler (or direct `Effect` value) accepted by `EffectHyper.<verb>()`. */
export type EffectVerbHandler<
  Path extends string = string,
  Opts extends EffectRouteOpts | undefined = undefined,
  Ctx extends AppContext = AppContext,
  Ret extends EffectAnyHandlerReturn = EffectAnyHandlerReturn,
> = ((ctx: EffectVerbCtx<Path, Opts, Ctx>) => Ret) | Effect.Effect<HandlerReturn, any, any>

/** Typed error map whose known `_tag` keys autocomplete and infer `e` from `E`. */
export type TypedEffectErrorMap<E> = {
  [K in E extends { readonly _tag: infer T extends string } ? T : never]?: EffectErrorMapper<
    Extract<E, { readonly _tag: K }>
  >
} & {
  readonly [tag: string]: EffectErrorMapper<any> | undefined
}

/** Configuration options for `effectPlugin(...)`. */
export interface EffectPluginOptions<R = never, E = unknown, Scoped extends boolean = false> {
  /** Root Effect `Layer` providing services to route handlers and middleware. */
  readonly layer?: Layer.Layer<R, E, never> | undefined
  /** Caller-managed `ManagedRuntime` (reused directly, NOT disposed on `app.close()`). */
  readonly runtime?: ManagedRuntime.ManagedRuntime<R, E> | undefined
  /** Map Effect tagged error `_tag` names to HTTP statuses, `HyperError`, or `Response`. */
  readonly errors?: EffectErrorMap | undefined
  /** Fallback mapper for unhandled typed errors in the Effect `E` channel. */
  readonly onError?:
    ((error: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined) | undefined
  /** Optional mapper for unexpected Effect defects (`Effect.die`). */
  readonly onDefect?:
    ((defect: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined) | undefined
  /** Provide `HyperRequest`, `HyperContext`, `HyperHandlerContext` per request. Default: `true`. */
  readonly provideRequestContext?: boolean | undefined
  /** Interrupt the running Effect fiber when `req.signal` aborts. Default: `true`. */
  readonly interruptOnAbort?: boolean | undefined
  /** Wrap each Effect request in `Effect.withSpan("METHOD /path")`. Default: `false`. */
  readonly trace?: boolean | undefined
  /** Wrap each Effect request in `Effect.scoped(...)` for per-request `acquireRelease`. Default: `false`. */
  readonly scoped?: Scoped | undefined
  /** Build the `Layer` eagerly during `plugin.build()` instead of lazily on first request. Default: `false`. */
  readonly eager?: boolean | undefined
}

interface SharedEffectConfig {
  errorMap: Record<string, EffectErrorMapper<any>>
  onError: ((error: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined) | undefined
  onDefect:
    ((defect: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined) | undefined
  readonly provideRequestContext: boolean
  readonly interruptOnAbort: boolean
  readonly trace: boolean
  readonly scoped: boolean
  readonly eager: boolean
}

function makeRunOpts(cfg: SharedEffectConfig, routePath: string): RunEffectOptions {
  return {
    errors: cfg.errorMap,
    get onError() {
      return cfg.onError
    },
    get onDefect() {
      return cfg.onDefect
    },
    provideRequestContext: cfg.provideRequestContext,
    interruptOnAbort: cfg.interruptOnAbort,
    trace: cfg.trace,
    scoped: cfg.scoped,
    routePath,
  }
}

function transformRouteForEffect<R>(
  r: Route,
  holder: EffectRuntimeHolder<R>,
  cfg: SharedEffectConfig,
): Route {
  if (r.kind === "static") return r

  const rawFn = (r.handler as unknown as Record<PropertyKey, unknown>)[RAW_EFFECT_HANDLER] as
    ((ictx: InternalHandlerCtx) => unknown) | undefined
  const targetHandler = rawFn ?? (r.handler as unknown as (ictx: InternalHandlerCtx) => unknown)
  const opts = makeRunOpts(cfg, r.path)

  if (
    rawFn !== undefined &&
    targetHandler.length === 0 &&
    !cfg.provideRequestContext &&
    !cfg.trace
  ) {
    const zeroArg = targetHandler as unknown as () => unknown
    const wrappedZero = (): HandlerReturn | Promise<HandlerReturn> => {
      const out = zeroArg()
      if (Effect.isEffect(out)) {
        return runEffectFast(
          out as Effect.Effect<HandlerReturn, unknown, unknown>,
          holder,
          EMPTY_INTERNAL_CTX,
          opts,
        )
      }
      return out as HandlerReturn | Promise<HandlerReturn>
    }
    Object.defineProperty(wrappedZero, RAW_EFFECT_HANDLER, {
      value: targetHandler,
      configurable: true,
    })
    return { ...r, handler: wrappedZero as unknown as Route["handler"] }
  }

  if (rawFn !== undefined) {
    const wrapped = (ictx: InternalHandlerCtx): HandlerReturn | Promise<HandlerReturn> => {
      const out = targetHandler(ictx)
      if (Effect.isEffect(out)) {
        return runEffectFast(
          out as Effect.Effect<HandlerReturn, unknown, unknown>,
          holder,
          ictx,
          opts,
        )
      }
      return out as HandlerReturn | Promise<HandlerReturn>
    }
    Object.defineProperty(wrapped, RAW_EFFECT_HANDLER, {
      value: targetHandler,
      configurable: true,
    })
    return { ...r, handler: wrapped }
  }

  const activeEnv: ActiveEffectEnv = { holder, opts }
  const wrappedPlain = (ictx: InternalHandlerCtx): HandlerReturn | Promise<HandlerReturn> => {
    ;(ictx as unknown as Record<PropertyKey, unknown>)[ACTIVE_EFFECT_ENV] = activeEnv
    const out = targetHandler(ictx)
    if (Effect.isEffect(out)) {
      return runEffectFast(
        out as Effect.Effect<HandlerReturn, unknown, unknown>,
        holder,
        ictx,
        opts,
      )
    }
    return out as HandlerReturn | Promise<HandlerReturn>
  }

  return { ...r, handler: wrappedPlain }
}

const EMPTY_INTERNAL_CTX: InternalHandlerCtx = {
  req: new Request("http://local/"),
  url: new URL("http://local/"),
  params: Object.freeze({}) as Record<string, string>,
  query: undefined,
  headers: undefined,
  body: undefined,
  ctx: {} as AppContext,
  cookies: () => new Bun.CookieMap(""),
  responseHeaders: new Headers(),
}

function buildCoreEffectPlugin<R>(
  holder: EffectRuntimeHolder<R>,
  cfg: SharedEffectConfig,
): HyperPlugin {
  return {
    name: "@hyper/effect",
    transformRoute: (route: Route): Route => transformRouteForEffect(route, holder, cfg),
    ...(cfg.eager
      ? {
          build: async (): Promise<void> => {
            await holder.getContext()
          },
        }
      : {}),
    dispose: async (): Promise<void> => {
      await holder.dispose()
    },
  }
}

/** Dual-mode plugin returned by `effectPlugin(...)` (works with `new Hyper().use(...)` and `app({ plugins })`). */
export interface EffectPlugin<R = never> extends HyperPlugin {
  <C extends AppContext>(app: Hyper<C>): EffectHyper<C, R, never, never>
  readonly [HYPER_PLUGIN_EXTEND]: true
}

/** Covariant structural handle for mounting an `EffectHyper` sub-app without losing `RMissing` or `E`. */
export interface EffectSubApp<RMissing = never, E = never> extends HyperBuilderLike {
  readonly __effectSubApp__: {
    readonly missing: () => RMissing
    readonly error: () => E
  }
}

type MergeError<E, NewE> = unknown extends NewE ? E : E | NewE

type AfterHandler<Ctx extends AppContext, RProvided, RMissing, E, Ret> = EffectHyper<
  Ctx,
  RProvided,
  RMissing | Exclude<ExtractHandlerRequirements<Ret>, RProvided>,
  E | ExtractHandlerError<Ret>
>

type AfterEffect<Ctx extends AppContext, RProvided, RMissing, E, EDirect, RDirect> = EffectHyper<
  Ctx,
  RProvided,
  RMissing | Exclude<RDirect, RProvided | HyperRequestServices>,
  E | EDirect
>

type AfterOptsHandler<Ctx extends AppContext, RProvided, RMissing, E, O, Ret> = EffectHyper<
  Ctx,
  RProvided,
  | RMissing
  | Exclude<
      ExtractHandlerRequirements<Ret> | RouteMiddlewareRequirements<O>,
      RProvided | RouteProvidedServices<O>
    >,
  E | ExtractHandlerError<Ret> | RouteMiddlewareErrors<O>
>

type AfterOptsEffect<
  Ctx extends AppContext,
  RProvided,
  RMissing,
  E,
  O,
  EDirect,
  RDirect,
> = EffectHyper<
  Ctx,
  RProvided,
  | RMissing
  | Exclude<
      RDirect | RouteMiddlewareRequirements<O>,
      RProvided | RouteProvidedServices<O> | HyperRequestServices
    >,
  E | EDirect | RouteMiddlewareErrors<O>
>

/**
 * Effect-typed fluent builder tracking `Ctx`, `RProvided`, `RMissing`, and `E` bottom-up.
 * `.build()`, `.listen()`, `.fetch`, `serveEffect()`, and `serverLayer()` enforce `RMissing = never`.
 */
export class EffectHyper<
  Ctx extends AppContext = AppContext,
  RProvided = never,
  RMissing = never,
  E = never,
> implements EffectSubApp<RMissing, E> {
  readonly __hyperBuilder__ = true as const
  declare readonly __effectSubApp__: {
    readonly missing: () => RMissing
    readonly error: () => E
  }

  readonly #inner: Hyper<Ctx>
  #holder: EffectRuntimeHolder<RProvided>
  readonly #cfg: SharedEffectConfig
  readonly #effectMiddleware: EffectMiddleware[] = []

  constructor(inner: Hyper<Ctx>, holder: EffectRuntimeHolder<RProvided>, cfg: SharedEffectConfig) {
    this.#inner = inner
    this.#holder = holder
    this.#cfg = cfg
  }

  get prefix(): string {
    return this.#inner.prefix
  }

  get server(): Server<unknown> | undefined {
    return this.#inner.server
  }

  get name(): string {
    return this.#inner.name
  }

  get routeList(): readonly Route[] {
    return this.#inner.routeList
  }

  get routes(): BunRoutes {
    return this.#inner.routes
  }

  /** Own function property for `export default` Bun auto-serve; requires `RMissing = never`. */
  readonly fetch: [RMissing] extends [never]
    ? (req: Request) => Response | Promise<Response>
    : never = ((req: Request) => this.#inner.fetch(req)) as [RMissing] extends [never]
    ? (req: Request) => Response | Promise<Response>
    : never

  get port(): number {
    return this.#inner.port
  }

  get hostname(): string {
    return this.#inner.hostname
  }

  get idleTimeout(): number {
    return this.#inner.idleTimeout
  }

  get maxRequestBodySize(): number {
    return this.#inner.maxRequestBodySize
  }

  get reusePort(): boolean | undefined {
    return this.#inner.reusePort
  }

  get http2(): boolean | undefined {
    return this.#inner.http2
  }

  get tls(): import("bun").TLSOptions | undefined {
    return this.#inner.tls
  }

  get development(): boolean | undefined {
    return this.#inner.development
  }

  /** Access the underlying `Hyper<Ctx>` builder. */
  get hyper(): Hyper<Ctx> {
    return this.#inner
  }

  /** Provide a `Layer`, widening `RProvided` and subtracting `ROut` from `RMissing`. */
  provide<ROut, EOut, RIn extends RProvided>(
    layer: Layer.Layer<ROut, EOut, RIn>,
  ): EffectHyper<Ctx, RProvided | ROut, Exclude<RMissing, ROut>, E> {
    const current = this.#holder.getLayer()
    const combined = Layer.provideMerge(
      layer as unknown as Layer.Layer<ROut, unknown, RProvided>,
      current,
    ) as unknown as Layer.Layer<RProvided | ROut, unknown, never>
    this.#holder = this.#holder.setLayer(combined) as unknown as EffectRuntimeHolder<RProvided>
    return this as unknown as EffectHyper<Ctx, RProvided | ROut, Exclude<RMissing, ROut>, E>
  }

  /** Provide a single `Context.Service` directly without `Layer.succeed`. */
  provideService<I, S>(
    service: Context.Service<I, S>,
    impl: S,
  ): EffectHyper<Ctx, RProvided | I, Exclude<RMissing, I>, E> {
    return this.provide(Layer.succeed(service, impl))
  }

  /** Map a tagged Effect error (`_tag`) with autocomplete + inferred `e`, subtracting it from `E`. */
  catchTag<
    const Tag extends
      (E extends { readonly _tag: infer T extends string } ? T : never) | (string & {}),
  >(
    tag: Tag,
    mapper: EffectErrorMapper<
      [Extract<E, { readonly _tag: Tag }>] extends [never]
        ? unknown
        : Extract<E, { readonly _tag: Tag }>
    >,
  ): EffectHyper<Ctx, RProvided, RMissing, Exclude<E, { readonly _tag: Tag }>> {
    this.#cfg.errorMap[tag] = mapper
    return this as unknown as EffectHyper<
      Ctx,
      RProvided,
      RMissing,
      Exclude<E, { readonly _tag: Tag }>
    >
  }

  /** Map multiple tagged Effect errors at once (mirrors `Effect.catchTags`). */
  catchTags<const M extends TypedEffectErrorMap<E>>(
    map: M,
  ): EffectHyper<Ctx, RProvided, RMissing, Exclude<E, { readonly _tag: keyof M & string }>> {
    for (const [k, v] of Object.entries(map)) {
      if (v !== undefined) this.#cfg.errorMap[k] = v
    }
    return this as unknown as EffectHyper<
      Ctx,
      RProvided,
      RMissing,
      Exclude<E, { readonly _tag: keyof M & string }>
    >
  }

  /** Register a fallback mapper for unhandled typed errors (`E`). */
  catchError(
    mapper: (error: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined,
  ): this {
    this.#cfg.onError = mapper
    return this
  }

  /** Register a mapper for unexpected Effect defects (`Effect.die`). */
  catchDefect(
    mapper: (defect: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined,
  ): this {
    this.#cfg.onDefect = mapper
    return this
  }

  /** Create an isolated test `HyperApp` clone backed by a replacement `Layer` without mutating this app. */
  withLayer<ROut, EOut>(
    layer: Layer.Layer<ROut, EOut, never>,
    overrides?: TestOverrides,
  ): HyperApp {
    const clonedHolder = this.#holder.cloneWithLayer(
      layer as unknown as Layer.Layer<ROut, unknown, never>,
    )
    const clonedCfg: SharedEffectConfig = {
      ...this.#cfg,
      errorMap: { ...this.#cfg.errorMap },
    }
    const replacementPlugin = buildCoreEffectPlugin(clonedHolder, clonedCfg)
    return this.#inner.build().test({
      ...overrides,
      plugins: {
        ...overrides?.plugins,
        replace: {
          ...(overrides?.plugins?.replace ?? {}),
          "@hyper/effect": replacementPlugin,
        },
      },
    })
  }

  get<Path extends string, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    handler: (ctx: EffectVerbCtx<Path, undefined, Ctx>) => Ret,
  ): AfterHandler<Ctx, RProvided, RMissing, E, Ret>
  get<Path extends string, EDirect = never, RDirect = never>(
    path: Path,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterEffect<Ctx, RProvided, RMissing, E, EDirect, RDirect>
  get<Path extends string, const O extends EffectRouteOpts, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    opts: O,
    handler: (ctx: EffectVerbCtx<Path, O, Ctx>) => Ret,
  ): AfterOptsHandler<Ctx, RProvided, RMissing, E, O, Ret>
  get<Path extends string, const O extends EffectRouteOpts, EDirect = never, RDirect = never>(
    path: Path,
    opts: O,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterOptsEffect<Ctx, RProvided, RMissing, E, O, EDirect, RDirect>
  get(path: string, body: string): this
  get(path: string, a: unknown, b?: unknown): any {
    return this.#addVerb("GET", path, a, b)
  }

  post<Path extends string, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    handler: (ctx: EffectVerbCtx<Path, undefined, Ctx>) => Ret,
  ): AfterHandler<Ctx, RProvided, RMissing, E, Ret>
  post<Path extends string, EDirect = never, RDirect = never>(
    path: Path,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterEffect<Ctx, RProvided, RMissing, E, EDirect, RDirect>
  post<Path extends string, const O extends EffectRouteOpts, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    opts: O,
    handler: (ctx: EffectVerbCtx<Path, O, Ctx>) => Ret,
  ): AfterOptsHandler<Ctx, RProvided, RMissing, E, O, Ret>
  post<Path extends string, const O extends EffectRouteOpts, EDirect = never, RDirect = never>(
    path: Path,
    opts: O,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterOptsEffect<Ctx, RProvided, RMissing, E, O, EDirect, RDirect>
  post(path: string, body: string): this
  post(path: string, a: unknown, b?: unknown): any {
    return this.#addVerb("POST", path, a, b)
  }

  put<Path extends string, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    handler: (ctx: EffectVerbCtx<Path, undefined, Ctx>) => Ret,
  ): AfterHandler<Ctx, RProvided, RMissing, E, Ret>
  put<Path extends string, EDirect = never, RDirect = never>(
    path: Path,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterEffect<Ctx, RProvided, RMissing, E, EDirect, RDirect>
  put<Path extends string, const O extends EffectRouteOpts, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    opts: O,
    handler: (ctx: EffectVerbCtx<Path, O, Ctx>) => Ret,
  ): AfterOptsHandler<Ctx, RProvided, RMissing, E, O, Ret>
  put<Path extends string, const O extends EffectRouteOpts, EDirect = never, RDirect = never>(
    path: Path,
    opts: O,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterOptsEffect<Ctx, RProvided, RMissing, E, O, EDirect, RDirect>
  put(path: string, body: string): this
  put(path: string, a: unknown, b?: unknown): any {
    return this.#addVerb("PUT", path, a, b)
  }

  patch<Path extends string, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    handler: (ctx: EffectVerbCtx<Path, undefined, Ctx>) => Ret,
  ): AfterHandler<Ctx, RProvided, RMissing, E, Ret>
  patch<Path extends string, EDirect = never, RDirect = never>(
    path: Path,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterEffect<Ctx, RProvided, RMissing, E, EDirect, RDirect>
  patch<Path extends string, const O extends EffectRouteOpts, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    opts: O,
    handler: (ctx: EffectVerbCtx<Path, O, Ctx>) => Ret,
  ): AfterOptsHandler<Ctx, RProvided, RMissing, E, O, Ret>
  patch<Path extends string, const O extends EffectRouteOpts, EDirect = never, RDirect = never>(
    path: Path,
    opts: O,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterOptsEffect<Ctx, RProvided, RMissing, E, O, EDirect, RDirect>
  patch(path: string, body: string): this
  patch(path: string, a: unknown, b?: unknown): any {
    return this.#addVerb("PATCH", path, a, b)
  }

  delete<Path extends string, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    handler: (ctx: EffectVerbCtx<Path, undefined, Ctx>) => Ret,
  ): AfterHandler<Ctx, RProvided, RMissing, E, Ret>
  delete<Path extends string, EDirect = never, RDirect = never>(
    path: Path,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterEffect<Ctx, RProvided, RMissing, E, EDirect, RDirect>
  delete<Path extends string, const O extends EffectRouteOpts, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    opts: O,
    handler: (ctx: EffectVerbCtx<Path, O, Ctx>) => Ret,
  ): AfterOptsHandler<Ctx, RProvided, RMissing, E, O, Ret>
  delete<Path extends string, const O extends EffectRouteOpts, EDirect = never, RDirect = never>(
    path: Path,
    opts: O,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterOptsEffect<Ctx, RProvided, RMissing, E, O, EDirect, RDirect>
  delete(path: string, body: string): this
  delete(path: string, a: unknown, b?: unknown): any {
    return this.#addVerb("DELETE", path, a, b)
  }

  head<Path extends string, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    handler: (ctx: EffectVerbCtx<Path, undefined, Ctx>) => Ret,
  ): AfterHandler<Ctx, RProvided, RMissing, E, Ret>
  head<Path extends string, EDirect = never, RDirect = never>(
    path: Path,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterEffect<Ctx, RProvided, RMissing, E, EDirect, RDirect>
  head<Path extends string, const O extends EffectRouteOpts, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    opts: O,
    handler: (ctx: EffectVerbCtx<Path, O, Ctx>) => Ret,
  ): AfterOptsHandler<Ctx, RProvided, RMissing, E, O, Ret>
  head<Path extends string, const O extends EffectRouteOpts, EDirect = never, RDirect = never>(
    path: Path,
    opts: O,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterOptsEffect<Ctx, RProvided, RMissing, E, O, EDirect, RDirect>
  head(path: string, body: string): this
  head(path: string, a: unknown, b?: unknown): any {
    return this.#addVerb("HEAD", path, a, b)
  }

  options<Path extends string, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    handler: (ctx: EffectVerbCtx<Path, undefined, Ctx>) => Ret,
  ): AfterHandler<Ctx, RProvided, RMissing, E, Ret>
  options<Path extends string, EDirect = never, RDirect = never>(
    path: Path,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterEffect<Ctx, RProvided, RMissing, E, EDirect, RDirect>
  options<Path extends string, const O extends EffectRouteOpts, Ret extends EffectAnyHandlerReturn>(
    path: Path,
    opts: O,
    handler: (ctx: EffectVerbCtx<Path, O, Ctx>) => Ret,
  ): AfterOptsHandler<Ctx, RProvided, RMissing, E, O, Ret>
  options<Path extends string, const O extends EffectRouteOpts, EDirect = never, RDirect = never>(
    path: Path,
    opts: O,
    effect: Effect.Effect<HandlerReturn, EDirect, RDirect>,
  ): AfterOptsEffect<Ctx, RProvided, RMissing, E, O, EDirect, RDirect>
  options(path: string, body: string): this
  options(path: string, a: unknown, b?: unknown): any {
    return this.#addVerb("OPTIONS", path, a, b)
  }

  router(cfg: PlainRouter): this {
    this.#inner.router(cfg)
    return this
  }

  /** Attach Effect middleware, mount an `EffectHyper` sub-app, or delegate plain Hyper `.use()`. */
  use<RReq = never, RProvides = never, EMw = never>(
    mw: EffectMiddleware<Ctx, unknown, RReq, RProvides, EMw>,
  ): EffectHyper<
    Ctx,
    RProvided | RProvides,
    RMissing | Exclude<RReq, RProvided | HyperRequestServices>,
    MergeError<E, EMw>
  >
  use<SubMissing, SubE>(
    prefix: string,
    sub: EffectSubApp<SubMissing, SubE>,
  ): EffectHyper<Ctx, RProvided, RMissing | Exclude<SubMissing, RProvided>, MergeError<E, SubE>>
  use<SubMissing, SubE>(
    sub: EffectSubApp<SubMissing, SubE>,
  ): EffectHyper<Ctx, RProvided, RMissing | Exclude<SubMissing, RProvided>, MergeError<E, SubE>>
  use(prefix: string, sub: Hyper<any> | HyperBuilderLike): this
  use(arg: UseArg): this
  use(arg1: unknown, arg2?: unknown): unknown {
    if (arg2 === undefined && isEffectMiddleware(arg1)) {
      this.#effectMiddleware.push(arg1)
      return this
    }
    if (typeof arg1 === "string") {
      if (arg2 instanceof EffectHyper) {
        return this.#mountEffectSubApp(arg2, arg1)
      }
      this.#inner.use(arg1, arg2 as Hyper<any> | HyperBuilderLike)
      return this
    }
    if (arg1 instanceof EffectHyper) {
      return this.#mountEffectSubApp(arg1, "")
    }
    this.#inner.use(arg1 as UseArg)
    return this
  }

  #mountEffectSubApp(sub: EffectHyper<any, any, any, any>, extraPrefix: string): this {
    for (const [tag, mapper] of Object.entries(sub.#cfg.errorMap)) {
      if (!(tag in this.#cfg.errorMap)) {
        this.#cfg.errorMap[tag] = mapper
      }
    }
    if (this.#cfg.onError === undefined && sub.#cfg.onError !== undefined) {
      this.#cfg.onError = sub.#cfg.onError
    }
    if (this.#cfg.onDefect === undefined && sub.#cfg.onDefect !== undefined) {
      this.#cfg.onDefect = sub.#cfg.onDefect
    }

    const built = sub.#inner.build()
    const activeMws = this.#effectMiddleware.length > 0 ? this.#effectMiddleware.slice() : undefined

    const routes: Route[] = built.routeList.map((r) => {
      const path = extraPrefix ? joinPaths(extraPrefix, r.path) : r.path
      const fullPath = joinPaths(this.#inner.prefix, path)

      if (r.kind === "static") {
        if (activeMws === undefined) {
          return path === r.path ? r : { ...r, path }
        }
        const staticRes = r.staticResponse
        const baseStatic =
          staticRes !== undefined
            ? () => staticRes.clone()
            : (r.handler as unknown as (ictx: InternalHandlerCtx) => unknown)
        const composed = composeEffectMiddlewares(activeMws, baseStatic, fullPath)
        const { staticResponse: _drop, ...rest } = r
        return {
          ...rest,
          path,
          kind: "fn",
          handler: this.#wrapInnerRunner(composed, fullPath) as unknown as Route["handler"],
        }
      }

      const rawFn = (r.handler as unknown as Record<PropertyKey, unknown>)[RAW_EFFECT_HANDLER] as
        ((ictx: InternalHandlerCtx) => unknown) | undefined
      const baseHandler = rawFn ?? (r.handler as unknown as (ictx: InternalHandlerCtx) => unknown)
      const finalHandler =
        activeMws !== undefined
          ? composeEffectMiddlewares(activeMws, baseHandler, fullPath)
          : baseHandler
      const handler =
        rawFn !== undefined || activeMws !== undefined
          ? this.#wrapInnerRunner(finalHandler, fullPath)
          : finalHandler
      return { ...r, path, handler: handler as unknown as Route["handler"] }
    })

    this.#inner.use(routes)
    return this
  }

  #wrapInnerRunner(
    finalHandler: (ictx: InternalHandlerCtx) => unknown,
    fullPath: string,
  ): (ictx: InternalHandlerCtx) => HandlerReturn | Promise<HandlerReturn> {
    const defaultOpts = makeRunOpts(this.#cfg, fullPath)
    const innerRunner = (ictx: InternalHandlerCtx): HandlerReturn | Promise<HandlerReturn> => {
      const out = finalHandler(ictx)
      if (Effect.isEffect(out)) {
        const activeEnv = (ictx as unknown as Record<PropertyKey, unknown>)[ACTIVE_EFFECT_ENV] as
          ActiveEffectEnv | undefined
        return runEffectFast(
          out as Effect.Effect<HandlerReturn, unknown, unknown>,
          activeEnv?.holder ?? this.#holder,
          ictx,
          activeEnv?.opts ?? defaultOpts,
        )
      }
      return out as HandlerReturn | Promise<HandlerReturn>
    }
    Object.defineProperty(innerRunner, RAW_EFFECT_HANDLER, {
      value: finalHandler,
      configurable: true,
    })
    return innerRunner
  }

  plugin(p: HyperPlugin): this {
    this.#inner.plugin(p)
    return this
  }

  decorate<A extends object>(
    factory: (env?: unknown) => A | Promise<A>,
  ): EffectHyper<Ctx & Readonly<A>, RProvided, RMissing, E> {
    this.#inner.decorate(factory)
    return this as unknown as EffectHyper<Ctx & Readonly<A>, RProvided, RMissing, E>
  }

  derive<A extends object>(
    factory: (args: { ctx: Ctx; env?: unknown; req: Request }) => A | Promise<A>,
  ): EffectHyper<Ctx & Readonly<A>, RProvided, RMissing, E> {
    this.#inner.derive(factory)
    return this as unknown as EffectHyper<Ctx & Readonly<A>, RProvided, RMissing, E>
  }

  /** Declare env schema (accepts both raw Effect `Schema` and `StandardSchemaV1`). */
  env(cfg: EnvConfigLike): this {
    if (cfg.schema !== undefined) {
      this.#inner.env({
        ...cfg,
        schema: toStandardSchema(cfg.schema as EffectOrStandardSchema),
      })
    } else {
      this.#inner.env(cfg)
    }
    return this
  }

  security(overrides: Partial<SecurityDefaults>): this {
    this.#inner.security(overrides)
    return this
  }

  /** Compile the Hyper app. Requires all yielded Effect services to be satisfied (`RMissing = never`). */
  build(this: EffectHyper<Ctx, RProvided, never, E>): HyperApp {
    return this.#inner.build()
  }

  declare stop?: (drain?: boolean) => Promise<void>

  /** Start the Bun HTTP server. Requires all yielded Effect services to be satisfied (`RMissing = never`). */
  listen(
    this: EffectHyper<Ctx, RProvided, never, E>,
    portOrOpts?: number | ListenOptions,
  ): EffectHyper<Ctx, RProvided, never, E> & { stop(drain?: boolean): Promise<void> } {
    this.#inner.listen(portOrOpts)
    this.stop = (drain = true) => this.close(drain)
    return this as EffectHyper<Ctx, RProvided, never, E> & { stop(drain?: boolean): Promise<void> }
  }

  async close(drain = true): Promise<void> {
    delete this.stop
    await this.#inner.close(drain)
  }

  invoke(this: EffectHyper<Ctx, RProvided, never, E>, input: InvokeInput): Promise<InvokeResult> {
    return this.#inner.invoke(input)
  }

  toOpenAPI(cfg?: Parameters<HyperApp["toOpenAPI"]>[0]): ReturnType<HyperApp["toOpenAPI"]> {
    return this.#inner.toOpenAPI(cfg)
  }

  toMCPManifest(): ReturnType<HyperApp["toMCPManifest"]> {
    return this.#inner.toMCPManifest()
  }

  toClientManifest(): ReturnType<HyperApp["toClientManifest"]> {
    return this.#inner.toClientManifest()
  }

  test(this: EffectHyper<Ctx, RProvided, never, E>, overrides?: TestOverrides): HyperApp {
    return this.#inner.test(overrides)
  }

  #addVerb(method: HttpMethod, path: string, a: unknown, b?: unknown): this {
    const verbKey = method.toLowerCase() as
      "get" | "post" | "put" | "patch" | "delete" | "head" | "options"

    if (typeof a === "string" && b === undefined) {
      if (this.#effectMiddleware.length === 0) {
        this.#inner[verbKey](path, a)
        return this
      }
      const staticBody = a
      const fullPath = joinPaths(this.#inner.prefix, path)
      const finalHandler = composeEffectMiddlewares(
        this.#effectMiddleware.slice(),
        () => staticBody,
        fullPath,
      )
      this.#inner[verbKey](path, this.#wrapInnerRunner(finalHandler, fullPath) as unknown as never)
      return this
    }

    let rawOpts: EffectRouteOpts | undefined
    let rawInput: unknown
    if (b !== undefined) {
      rawOpts = a as EffectRouteOpts
      rawInput = b
    } else {
      rawInput = a
    }

    const rawHandler: (ictx: InternalHandlerCtx) => unknown = Effect.isEffect(rawInput)
      ? () => rawInput
      : isGeneratorFunction(rawInput)
        ? (Effect.fnUntraced(rawInput) as unknown as (ictx: InternalHandlerCtx) => unknown)
        : (rawInput as (ictx: InternalHandlerCtx) => unknown)

    const fullPath = joinPaths(this.#inner.prefix, path)
    const routeEffectMws: EffectMiddleware[] = []
    const routePlainMws: Middleware[] = []

    if (rawOpts?.use !== undefined) {
      for (const mw of rawOpts.use) {
        if (isEffectMiddleware(mw)) {
          routeEffectMws.push(mw)
        } else {
          routePlainMws.push(mw)
        }
      }
    }

    const allEffectMws =
      this.#effectMiddleware.length > 0 || routeEffectMws.length > 0
        ? [...this.#effectMiddleware, ...routeEffectMws]
        : []

    const finalHandler =
      allEffectMws.length > 0
        ? composeEffectMiddlewares(allEffectMws, rawHandler, fullPath)
        : rawHandler

    const innerRunner = this.#wrapInnerRunner(finalHandler, fullPath)

    if (rawOpts === undefined) {
      this.#inner[verbKey](path, innerRunner as unknown as never)
      return this
    }

    const coreOpts = convertEffectRouteOpts(rawOpts, routePlainMws)
    this.#inner[verbKey](path, coreOpts, innerRunner as unknown as never)
    return this
  }
}

function convertEffectRouteOpts(opts: EffectRouteOpts, plainMws: readonly Middleware[]): RouteOpts {
  let throwsMap: Record<number, StandardSchemaV1> | undefined
  if (opts.throws !== undefined) {
    throwsMap = {}
    for (const [k, v] of Object.entries(opts.throws)) {
      throwsMap[Number(k)] = toStandardSchema(v)
    }
  }
  let errorsMap: Record<string, StandardSchemaV1> | undefined
  if (opts.errors !== undefined) {
    errorsMap = {}
    for (const [k, v] of Object.entries(opts.errors)) {
      errorsMap[k] = toStandardSchema(v)
    }
  }
  return {
    ...(opts.params !== undefined && { params: toStandardSchema(opts.params) }),
    ...(opts.query !== undefined && { query: toStandardSchema(opts.query) }),
    ...(opts.body !== undefined && { body: toStandardSchema(opts.body) }),
    ...(opts.headers !== undefined && { headers: toStandardSchema(opts.headers) }),
    ...(opts.meta !== undefined && { meta: opts.meta }),
    ...(plainMws.length > 0 && { use: plainMws }),
    ...(throwsMap !== undefined && { throws: throwsMap }),
    ...(errorsMap !== undefined && { errors: errorsMap }),
  }
}

/** Create the opt-in `@hyper/effect` plugin. */
export function effectPlugin<R = never, E = never, Scoped extends boolean = false>(
  options: EffectPluginOptions<R, E, Scoped> = {},
): EffectPlugin<Scoped extends true ? R | Scope.Scope : R> {
  type ROut = Scoped extends true ? R | Scope.Scope : R
  const holder = new EffectRuntimeHolder<ROut>({
    ...(options.runtime !== undefined && {
      runtime: options.runtime as ManagedRuntime.ManagedRuntime<ROut, unknown>,
    }),
    ...(options.layer !== undefined && {
      layer: options.layer as Layer.Layer<ROut, unknown, never>,
    }),
  })

  const cfg: SharedEffectConfig = {
    errorMap: options.errors ? { ...options.errors } : {},
    onError: options.onError,
    onDefect: options.onDefect,
    provideRequestContext: options.provideRequestContext !== false,
    interruptOnAbort: options.interruptOnAbort !== false,
    trace: options.trace === true,
    scoped: options.scoped === true,
    eager: options.eager === true,
  }

  const corePlugin = buildCoreEffectPlugin(holder, cfg)

  const extend = <C extends AppContext>(instance: Hyper<C>): EffectHyper<C, ROut, never, never> => {
    instance.plugin(corePlugin)
    return new EffectHyper<C, ROut, never, never>(instance, holder, cfg)
  }

  Object.defineProperty(extend, "name", { value: corePlugin.name, configurable: true })
  Object.assign(extend, {
    transformRoute: corePlugin.transformRoute,
    ...(corePlugin.build !== undefined && { build: corePlugin.build }),
    dispose: corePlugin.dispose,
    [HYPER_PLUGIN_EXTEND]: true as const,
  })
  return extend as unknown as EffectPlugin<ROut>
}

/** Options accepted by `hyperEffect(...)`. */
export interface HyperEffectOptions<R = never, E = unknown, Scoped extends boolean = false>
  extends HyperOptions, EffectPluginOptions<R, E, Scoped> {}

/** Primary Effect v4 + Hyper factory for root apps and modular sub-apps. */
export function hyperEffect<R = never, E = never, Scoped extends boolean = false>(
  options: HyperEffectOptions<R, E, Scoped> = {},
): EffectHyper<AppContext, Scoped extends true ? R | Scope.Scope : R, never, never> {
  const {
    layer,
    runtime,
    errors,
    onError,
    onDefect,
    provideRequestContext,
    interruptOnAbort,
    trace,
    scoped,
    eager,
    ...hyperOpts
  } = options

  return new Hyper(hyperOpts).use(
    effectPlugin<R, E, Scoped>({
      ...(layer !== undefined && { layer }),
      ...(runtime !== undefined && { runtime }),
      ...(errors !== undefined && { errors }),
      ...(onError !== undefined && { onError }),
      ...(onDefect !== undefined && { onDefect }),
      ...(provideRequestContext !== undefined && { provideRequestContext }),
      ...(interruptOnAbort !== undefined && { interruptOnAbort }),
      ...(trace !== undefined && { trace }),
      ...(scoped !== undefined && { scoped }),
      ...(eager !== undefined && { eager }),
    }),
  )
}

/** Server target accepted by `serveEffect(...)` (enforces `RMissing = never` for `EffectHyper`). */
export type ServeEffectTarget =
  | (EffectSubApp<never, unknown> & {
      listen(opts?: number | ListenOptions): unknown
      close(drain?: boolean): Promise<void>
      readonly server: Server<unknown> | undefined
    })
  | {
      readonly __effectSubApp__?: never
      listen(opts?: number | ListenOptions): unknown
      close(drain?: boolean): Promise<void>
      readonly server: Server<unknown> | undefined
    }

/** Service identifier for the live `Bun.Server` managed by `serverLayer(...)`. */
export interface HyperServer {
  readonly _tag: "@hyper/effect/HyperServer"
}

/** Effect `Context.Service` tag exposing the running `Bun.Server` inside `serverLayer(...)`. */
export const HyperServer: Context.Service<HyperServer, Server<unknown> | undefined> =
  Context.Service<HyperServer, Server<unknown> | undefined>("@hyper/effect/HyperServer")

/** Run a `Hyper` or satisfied `EffectHyper` server as a scoped Effect resource. */
export function serveEffect(
  target: ServeEffectTarget,
  portOrOpts?: number | ListenOptions,
): Effect.Effect<Server<unknown> | undefined, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync(() => {
      target.listen(portOrOpts)
      return target.server
    }),
    () => Effect.promise(() => target.close(true)),
  )
}

/** Expose a `Hyper` or satisfied `EffectHyper` server as a composable `Layer<HyperServer>`. */
export function serverLayer(
  target: ServeEffectTarget,
  portOrOpts?: number | ListenOptions,
): Layer.Layer<HyperServer, never, never> {
  return Layer.effect(HyperServer, serveEffect(target, portOrOpts))
}
