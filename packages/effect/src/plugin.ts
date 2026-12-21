/**
 * `@hyper/effect` plugin & native `EffectHyper` fluent builder.
 *
 * Opt-in usage on any `Hyper` app:
 *
 *   import { Hyper } from "@hyper/core"
 *   import { effectPlugin } from "@hyper/effect"
 *
 *   export default new Hyper()
 *     .use(effectPlugin({ layer: AppLive, errors: { UserNotFound: 404 } }))
 *     .get("/users/:id", ({ params }) =>
 *       Effect.gen(function* () {
 *         const db = yield* Database
 *         return yield* db.find(params.id)
 *       }),
 *     )
 *
 * Also works with `app({ routes, plugins: [effectPlugin({ layer: AppLive })] })`,
 * or via the shorthand `hyperEffect({ layer: AppLive })`.
 *
 * Performance guarantees:
 *  - Apps that do not use `@hyper/effect` pay ZERO runtime cost.
 *  - Plain Hyper routes & static string shortcuts on an `EffectHyper` app
 *    still compile to Bun's native zero-overhead routes!
 *  - Sync Effect handlers execute via `fiber.pollUnsafe()` with ZERO Promise
 *    allocation, returning `Response` synchronously to `Bun.serve`.
 *  - Async Effect handlers allocate a single Promise and automatically
 *    interrupt their fiber on `req.signal` abort.
 */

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
} from "./middleware.ts"
import { type EffectHandlerReturn, RAW_EFFECT_HANDLER } from "./route.ts"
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
  readonly use?: readonly (Middleware | EffectMiddleware)[]
  readonly throws?: Record<number, EffectOrStandardSchema>
  readonly errors?: Record<string, EffectOrStandardSchema>
}

/** Extract services provided (`RProvides`) by any `EffectMiddleware` in a route's `use` array. */
export type ExtractMiddlewareProvides<M> =
  // biome-ignore lint/suspicious/noExplicitAny: contravariant middleware parameters
  M extends EffectMiddleware<any, any, any, infer P> ? P : never

/** Services injected per-route via `opts.use: [effectMiddleware]`. */
export type RouteProvidedServices<Opts> = Opts extends {
  readonly use?: readonly (infer M)[] | undefined
}
  ? ExtractMiddlewareProvides<M>
  : never

/** Typed handler (or direct `Effect` value) accepted by `EffectHyper<Ctx, R>.<verb>()`. */
export type EffectVerbHandler<
  Path extends string = string,
  Opts extends EffectRouteOpts | undefined = undefined,
  Ctx extends AppContext = AppContext,
  R = never,
> =
  | ((
      ctx: HandlerCtx<
        Opts extends { params: infer P }
          ? InferEffectOrStandard<P, PathParams<Path>>
          : PathParams<Path>,
        Opts extends { query: infer Q } ? InferEffectOrStandard<Q, unknown> : unknown,
        Opts extends { body: infer B } ? InferEffectOrStandard<B, unknown> : unknown,
        Opts extends { headers: infer H } ? InferEffectOrStandard<H, unknown> : unknown,
        Ctx
      >,
    ) => EffectHandlerReturn<R | RouteProvidedServices<Opts>>)
  | Effect.Effect<HandlerReturn, unknown, R | RouteProvidedServices<Opts> | HyperRequestServices>

/** Configuration options for `effectPlugin(...)`. */
export interface EffectPluginOptions<R = never, E = unknown, Scoped extends boolean = false> {
  /** Root Effect `Layer` providing services to route handlers and middleware. */
  readonly layer?: Layer.Layer<R, E, never> | undefined
  /**
   * Caller-managed `ManagedRuntime`. When provided, Hyper reuses it directly
   * and will NOT dispose it on `app.close()`.
   */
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
  /**
   * Wrap each Effect request in `Effect.scoped(...)` so route handlers can use
   * `Effect.acquireRelease` / `Effect.addFinalizer` directly without manually
   * calling `Effect.scoped(...)`. Default: `false` (zero overhead when unused).
   */
  readonly scoped?: Scoped | undefined
  /**
   * Build the `Layer` eagerly during `plugin.build()` on boot instead of
   * lazily on the first Effect route call. Default: `false`.
   */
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
    onError: cfg.onError,
    onDefect: cfg.onDefect,
    provideRequestContext: cfg.provideRequestContext,
    interruptOnAbort: cfg.interruptOnAbort,
    trace: cfg.trace,
    scoped: cfg.scoped,
    routePath,
  }
}

/**
 * Wrap a compiled Hyper `Route` so any `Effect` returned by its handler runs
 * through `holder` using the sync-first `runEffectFast` path.
 *
 * Static routes (`kind === "static"`) are returned untouched so Bun serves
 * them natively with zero JS execution.
 */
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

  // Preserve `handler.length === 0` only when we can skip RequestContext
  // (i.e. target handler takes 0 args AND provideRequestContext is false).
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

  // Fast path: no outer plain Hyper middleware wraps the handler.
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

  // Plain-middleware path: expose `{ holder, opts }` on `ictx` so any inner
  // Effect handler runs to a real `Response` inside `await next()` (honoring
  // `.withLayer()` overrides and letting `etag()`, `rateLimit()`, etc. inspect
  // the real response).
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

/**
 * The plugin value returned by `effectPlugin(...)`.
 *
 * Works in BOTH modes:
 *  1. `new Hyper().use(effectPlugin(...))` — invokes `[HYPER_PLUGIN_EXTEND]`
 *     and returns a fully Effect-typed `EffectHyper<Ctx, R>` builder!
 *  2. `app({ routes, plugins: [effectPlugin(...)] })` — acts as a standard
 *     `HyperPlugin` via `transformRoute` + `dispose`.
 */
export interface EffectPlugin<R = never> extends HyperPlugin {
  <C extends AppContext>(app: Hyper<C>): EffectHyper<C, R>
  readonly [HYPER_PLUGIN_EXTEND]: true
}

/**
 * Effect-typed fluent builder returned by `new Hyper().use(effectPlugin(...))`
 * and `hyperEffect(...)`.
 *
 * Delegates directly to the underlying `Hyper<Ctx>` so every Hyper feature
 * (Bun native routes, default-export auto-serve, OpenAPI, MCP, typed client,
 * sub-app composition, security defaults, `.listen()`, `.close()`, `.invoke()`)
 * works identically while adding compile-time Effect `R` enforcement, Effect
 * `Schema` auto-adaptation, Effect middleware composition, `.provide()`,
 * `.provideService()`, `.catchTag()`, and `.withLayer()` for tests.
 */
export class EffectHyper<
  Ctx extends AppContext = AppContext,
  R = never,
> implements HyperBuilderLike {
  /** Duck-typed brand recognized by `Hyper.use()` and Hyper CLI tooling. */
  readonly __hyperBuilder__ = true as const

  readonly #inner: Hyper<Ctx>
  #holder: EffectRuntimeHolder<R>
  readonly #cfg: SharedEffectConfig
  readonly #effectMiddleware: EffectMiddleware[] = []

  constructor(inner: Hyper<Ctx>, holder: EffectRuntimeHolder<R>, cfg: SharedEffectConfig) {
    this.#inner = inner
    this.#holder = holder
    this.#cfg = cfg
  }

  // -----------------------------------------------------------------
  // Introspection & Bun default-export auto-serve surface
  // -----------------------------------------------------------------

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

  /**
   * Own function property so `export default new Hyper().use(effectPlugin(...))`
   * is natively auto-served by `bun src/app.ts` / `bun --hot` without `.listen()`.
   */
  readonly fetch: (req: Request) => Response | Promise<Response> = (req) => this.#inner.fetch(req)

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

  /** Access the underlying `Hyper<Ctx>` builder if needed. */
  get hyper(): Hyper<Ctx> {
    return this.#inner
  }

  // -----------------------------------------------------------------
  // Effect-native DI & error-mapping chain methods
  // -----------------------------------------------------------------

  /**
   * Merge an Effect `Layer` into the app runtime, widening `R` to `R | ROut`.
   * Supports both independent layers (`RIn = never`) and dependent layers
   * (`RIn extends R`, satisfied by previously provided layers).
   */
  provide<ROut, EOut, RIn extends R>(
    layer: Layer.Layer<ROut, EOut, RIn>,
  ): EffectHyper<Ctx, R | ROut> {
    const current = this.#holder.getLayer()
    const combined = Layer.provideMerge(
      layer as unknown as Layer.Layer<ROut, unknown, R>,
      current,
    ) as unknown as Layer.Layer<R | ROut, unknown, never>
    this.#holder = this.#holder.setLayer(combined) as unknown as EffectRuntimeHolder<R>
    return this as unknown as EffectHyper<Ctx, R | ROut>
  }

  /** Provide a single Effect `Context.Service` directly without `Layer.succeed`. */
  provideService<I, S>(service: Context.Service<I, S>, impl: S): EffectHyper<Ctx, R | I> {
    return this.provide(Layer.succeed(service, impl))
  }

  /** Map an Effect error with `_tag === tag` to an HTTP status, `HyperError`, or `Response`. */
  catchTag<const Tag extends string, E = unknown>(tag: Tag, mapper: EffectErrorMapper<E>): this {
    this.#cfg.errorMap[tag] = mapper
    return this
  }

  /** Map multiple tagged Effect errors at once (mirrors `Effect.catchTags`). */
  catchTags(map: EffectErrorMap): this {
    for (const [k, v] of Object.entries(map)) {
      this.#cfg.errorMap[k] = v
    }
    return this
  }

  /** Register a fallback mapper for unhandled Effect typed errors (`E`). */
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

  /**
   * Create a test-scoped immutable `HyperApp` clone backed by a replacement
   * Effect `Layer` (e.g. mock repositories, in-memory clocks, stubbed clients)
   * without mutating this app.
   */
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
    return this.build().test({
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

  // -----------------------------------------------------------------
  // Verb shortcuts (Effect + plain handlers + Effect/Standard Schemas)
  // -----------------------------------------------------------------

  get<Path extends string>(path: Path, handler: EffectVerbHandler<Path, undefined, Ctx, R>): this
  get<Path extends string, const O extends EffectRouteOpts>(
    path: Path,
    opts: O,
    handler: EffectVerbHandler<Path, O, Ctx, R>,
  ): this
  get(path: string, body: string): this
  get(path: string, a: unknown, b?: unknown): this {
    return this.#addVerb("GET", path, a, b)
  }

  post<Path extends string>(path: Path, handler: EffectVerbHandler<Path, undefined, Ctx, R>): this
  post<Path extends string, const O extends EffectRouteOpts>(
    path: Path,
    opts: O,
    handler: EffectVerbHandler<Path, O, Ctx, R>,
  ): this
  post(path: string, body: string): this
  post(path: string, a: unknown, b?: unknown): this {
    return this.#addVerb("POST", path, a, b)
  }

  put<Path extends string>(path: Path, handler: EffectVerbHandler<Path, undefined, Ctx, R>): this
  put<Path extends string, const O extends EffectRouteOpts>(
    path: Path,
    opts: O,
    handler: EffectVerbHandler<Path, O, Ctx, R>,
  ): this
  put(path: string, body: string): this
  put(path: string, a: unknown, b?: unknown): this {
    return this.#addVerb("PUT", path, a, b)
  }

  patch<Path extends string>(path: Path, handler: EffectVerbHandler<Path, undefined, Ctx, R>): this
  patch<Path extends string, const O extends EffectRouteOpts>(
    path: Path,
    opts: O,
    handler: EffectVerbHandler<Path, O, Ctx, R>,
  ): this
  patch(path: string, body: string): this
  patch(path: string, a: unknown, b?: unknown): this {
    return this.#addVerb("PATCH", path, a, b)
  }

  delete<Path extends string>(path: Path, handler: EffectVerbHandler<Path, undefined, Ctx, R>): this
  delete<Path extends string, const O extends EffectRouteOpts>(
    path: Path,
    opts: O,
    handler: EffectVerbHandler<Path, O, Ctx, R>,
  ): this
  delete(path: string, body: string): this
  delete(path: string, a: unknown, b?: unknown): this {
    return this.#addVerb("DELETE", path, a, b)
  }

  head<Path extends string>(path: Path, handler: EffectVerbHandler<Path, undefined, Ctx, R>): this
  head<Path extends string, const O extends EffectRouteOpts>(
    path: Path,
    opts: O,
    handler: EffectVerbHandler<Path, O, Ctx, R>,
  ): this
  head(path: string, body: string): this
  head(path: string, a: unknown, b?: unknown): this {
    return this.#addVerb("HEAD", path, a, b)
  }

  options<Path extends string>(
    path: Path,
    handler: EffectVerbHandler<Path, undefined, Ctx, R>,
  ): this
  options<Path extends string, const O extends EffectRouteOpts>(
    path: Path,
    opts: O,
    handler: EffectVerbHandler<Path, O, Ctx, R>,
  ): this
  options(path: string, body: string): this
  options(path: string, a: unknown, b?: unknown): this {
    return this.#addVerb("OPTIONS", path, a, b)
  }

  // -----------------------------------------------------------------
  // Composition & Hyper lifecycle delegation
  // -----------------------------------------------------------------

  router(cfg: PlainRouter): this {
    this.#inner.router(cfg)
    return this
  }

  /**
   * Polymorphic `.use()` — supports Effect middleware (widening `R` with any
   * provided services!), plain Hyper middleware, sub-apps, routes, groups,
   * plugins, and ESM namespaces.
   */
  use<RReq extends R | HyperRequestServices, RProvides = never>(
    mw: EffectMiddleware<Ctx, unknown, RReq, RProvides>,
  ): EffectHyper<Ctx, R | RProvides>
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous sub-app Ctx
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
      // biome-ignore lint/suspicious/noExplicitAny: forwarded to Hyper.use
      this.#inner.use(arg1, arg2 as Hyper<any> | HyperBuilderLike)
      return this
    }
    if (arg1 instanceof EffectHyper) {
      return this.#mountEffectSubApp(arg1, "")
    }
    this.#inner.use(arg1 as UseArg)
    return this
  }

  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous sub-app Ctx / R
  #mountEffectSubApp(sub: EffectHyper<any, any>, extraPrefix: string): this {
    // Inherit child error mappings without clobbering parent overrides
    for (const [tag, mapper] of Object.entries(sub.#cfg.errorMap)) {
      if (!(tag in this.#cfg.errorMap)) {
        this.#cfg.errorMap[tag] = mapper
      }
    }
    // Unwrap child routes so they bind cleanly to this parent's single
    // EffectRuntimeHolder (sharing Layers, PubSub/scoped resources, and `.withLayer()`).
    const built = sub.build()
    const routes: Route[] = built.routeList.map((r) => {
      const path = extraPrefix ? joinPaths(extraPrefix, r.path) : r.path
      if (r.kind === "static") return path === r.path ? r : { ...r, path }
      const rawFn = (r.handler as unknown as Record<PropertyKey, unknown>)[RAW_EFFECT_HANDLER] as
        ((ictx: InternalHandlerCtx) => unknown) | undefined
      const baseHandler = rawFn ?? (r.handler as unknown as (ictx: InternalHandlerCtx) => unknown)
      const fullPath = joinPaths(this.#inner.prefix, path)
      const finalHandler =
        this.#effectMiddleware.length > 0
          ? composeEffectMiddlewares(this.#effectMiddleware.slice(), baseHandler, fullPath)
          : baseHandler
      const handler =
        rawFn !== undefined || this.#effectMiddleware.length > 0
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
    const innerRunner = (ictx: InternalHandlerCtx): HandlerReturn | Promise<HandlerReturn> => {
      const out = finalHandler(ictx)
      if (Effect.isEffect(out)) {
        const activeEnv = (ictx as unknown as Record<PropertyKey, unknown>)[ACTIVE_EFFECT_ENV] as
          ActiveEffectEnv | undefined
        return runEffectFast(
          out as Effect.Effect<HandlerReturn, unknown, unknown>,
          activeEnv?.holder ?? this.#holder,
          ictx,
          activeEnv?.opts ?? makeRunOpts(this.#cfg, fullPath),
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
  ): EffectHyper<Ctx & Readonly<A>, R> {
    this.#inner.decorate(factory)
    return this as unknown as EffectHyper<Ctx & Readonly<A>, R>
  }

  derive<A extends object>(
    factory: (args: { ctx: Ctx; env?: unknown; req: Request }) => A | Promise<A>,
  ): EffectHyper<Ctx & Readonly<A>, R> {
    this.#inner.derive(factory)
    return this as unknown as EffectHyper<Ctx & Readonly<A>, R>
  }

  /**
   * Declare env schema (accepts both raw Effect `Schema` and `StandardSchemaV1`).
   * Parsed at boot; `parseEnv` throws with actionable diagnostics on invalid input.
   */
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

  build(): HyperApp {
    return this.#inner.build()
  }

  declare stop?: (drain?: boolean) => Promise<void>

  listen(portOrOpts?: number | ListenOptions): this & { stop(drain?: boolean): Promise<void> } {
    this.#inner.listen(portOrOpts)
    this.stop = (drain = true) => this.close(drain)
    return this as this & { stop(drain?: boolean): Promise<void> }
  }

  async close(drain = true): Promise<void> {
    delete this.stop
    await this.#inner.close(drain)
  }

  invoke(input: InvokeInput): Promise<InvokeResult> {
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

  test(overrides?: TestOverrides): HyperApp {
    return this.#inner.test(overrides)
  }

  // -----------------------------------------------------------------
  // Internal route registration
  // -----------------------------------------------------------------

  #addVerb(method: HttpMethod, path: string, a: unknown, b?: unknown): this {
    const verbKey = method.toLowerCase() as
      "get" | "post" | "put" | "patch" | "delete" | "head" | "options"

    // Static string shortcut: pass straight through to `Hyper` for native zero-JS serving!
    if (typeof a === "string" && b === undefined) {
      this.#inner[verbKey](path, a)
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

    // Wrap so plain Hyper middleware (`app.use(plainMw)`, `{ use: [plainMw, effMw] }`,
    // `rateLimit()`, `etag()`, etc.) receives a resolved `Response` from `next()`.
    // Tagging `[RAW_EFFECT_HANDLER]` lets `transformRouteForEffect` bypass this
    // indirection completely when no plain middleware wraps the route.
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

/**
 * Create the opt-in `@hyper/effect` plugin.
 *
 * Works with BOTH:
 *  - `new Hyper().use(effectPlugin({ layer: AppLive }))` → returns an
 *    `EffectHyper<Ctx, R>` with native Effect handler inference, Effect Schema
 *    validation, `.provide()`, `.provideService()`, `.catchTag()`, and
 *    `.withLayer()`.
 *  - `app({ routes, plugins: [effectPlugin({ layer: AppLive })] })` → wraps
 *    routes at build time with zero overhead on non-Effect apps.
 */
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

  const extend = <C extends AppContext>(instance: Hyper<C>): EffectHyper<C, ROut> => {
    instance.plugin(corePlugin)
    return new EffectHyper<C, ROut>(instance, holder, cfg)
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

/** Options accepted by the `hyperEffect(...)` shorthand factory. */
export interface HyperEffectOptions<R = never, E = unknown, Scoped extends boolean = false>
  extends HyperOptions, EffectPluginOptions<R, E, Scoped> {}

/**
 * Convenience factory: `hyperEffect({ prefix, layer, errors, ... })` is
 * equivalent to `new Hyper(hyperOpts).use(effectPlugin(effectOpts))`.
 */
export function hyperEffect<R = never, E = never, Scoped extends boolean = false>(
  options: HyperEffectOptions<R, E, Scoped> = {},
): EffectHyper<AppContext, Scoped extends true ? R | Scope.Scope : R> {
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

/** Server target accepted by `serveEffect(...)`. */
export interface ServeEffectTarget {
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

/**
 * Run a `Hyper` or `EffectHyper` server as a scoped Effect resource.
 *
 * Acquires the live `Bun.Server` via `.listen()` and gracefully drains +
 * disposes the app & its Effect `ManagedRuntime` when the `Scope` closes.
 *
 *   const program = Effect.scoped(
 *     Effect.gen(function* () {
 *       const server = yield* serveEffect(app, { port: 3000 })
 *       yield* Effect.never
 *     }),
 *   )
 */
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

/**
 * Expose a `Hyper` or `EffectHyper` server as a composable Effect `Layer<HyperServer>`.
 *
 * Ideal for pure Effect applications booted via `Layer.launch(ServerLive)`:
 *
 *   const ServerLive = serverLayer(api, { port: 3000 })
 *   await Effect.runPromise(Layer.launch(ServerLive))
 */
export function serverLayer(
  target: ServeEffectTarget,
  portOrOpts?: number | ListenOptions,
): Layer.Layer<HyperServer> {
  return Layer.effect(HyperServer, serveEffect(target, portOrOpts))
}
