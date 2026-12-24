/** Effect-typed fluent `EffectHyper` builder with bottom-up `R` / `E` inference and fail-closed sub-app mounting. */

import {
  type AppContext,
  BODY_RUNTIME,
  type BunRoutes,
  type EnvConfigLike,
  GroupBuilder,
  HYPER_BUILDER_BRAND,
  type HandlerCtx,
  type HandlerReturn,
  type HttpMethod,
  Hyper,
  type HyperApp,
  type HyperBuilderLike,
  type HyperPlugin,
  type InternalHandlerCtx,
  type InvokeInput,
  type InvokeResult,
  type ListenOptions,
  type Middleware,
  type PlainRouter,
  type Route,
  RouteBuilder,
  type RouteGroup,
  type RouteHandler,
  type RouteOpts,
  type SecurityDefaults,
  type TestOverrides,
  type UseArg,
  fromPlainRouter,
  invoke,
  joinPaths,
  testApp,
  toClientManifest,
  toMCPManifest,
  toOpenAPI,
} from "@hyper/core"
import type { Server, TLSOptions, WebSocketHandler } from "bun"
import { Context, Effect, Layer } from "effect"
import type { EffectErrorMapper, EffectErrorResult } from "./errors.ts"
import {
  type EffectMiddleware,
  applyMixedMiddleware,
  isEffectMiddleware,
  normalizeEffectFn,
} from "./middleware.ts"
import { buildCoreEffectPlugin, cloneEffectConfig, makeRunOpts } from "./plugin.ts"
import {
  type EffectRouteMeta,
  type EffectRuntimeHolder,
  getActiveEffectEnv,
  getActiveFiberContext,
  mergeRunOpts,
  runEffectFast,
  runEffectWithContext,
  runEffectWithMergedHolder,
  setEffectRouteMeta,
} from "./runtime.ts"
import type { ExtractHandlerError } from "./route.ts"
import { type EffectOrStandardSchema, convertSchemaRecord, toStandardSchema } from "./schema.ts"
import type { HyperRequestServices } from "./services.ts"
import type {
  EffectAnyHandlerReturn,
  EffectRouteOpts,
  EffectSubApp,
  EffectVerbCtx,
  ExtractHandlerRequirements,
  RouteMiddlewareErrors,
  RouteMiddlewareRequirements,
  RouteProvidedServices,
  SharedEffectConfig,
  TypedEffectErrorMap,
} from "./types.ts"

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
  readonly #middleware: (Middleware | EffectMiddleware)[] = []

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

  get websocket(): WebSocketHandler<unknown> | undefined {
    return this.#inner.websocket as WebSocketHandler<unknown> | undefined
  }

  /** Own function property for `export default` Bun auto-serve; requires `RMissing = never`. */
  readonly fetch: [RMissing] extends [never]
    ? (req: Request, server?: unknown) => Response | Promise<Response>
    : never = ((req: Request, server?: unknown) => this.#inner.fetch(req, server)) as [
    RMissing,
  ] extends [never]
    ? (req: Request, server?: unknown) => Response | Promise<Response>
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

  get tls(): TLSOptions | undefined {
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
    this.#cfg.hasOwnRuntime = true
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
    const clonedCfg = cloneEffectConfig(this.#cfg)
    clonedCfg.hasOwnRuntime = true
    const replacementPlugin = buildCoreEffectPlugin(clonedHolder, clonedCfg)
    return testApp(this.#inner.build(), {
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
  get(path: string, a: unknown, b?: unknown): unknown {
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
  post(path: string, a: unknown, b?: unknown): unknown {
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
  put(path: string, a: unknown, b?: unknown): unknown {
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
  patch(path: string, a: unknown, b?: unknown): unknown {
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
  delete(path: string, a: unknown, b?: unknown): unknown {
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
  head(path: string, a: unknown, b?: unknown): unknown {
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
  options(path: string, a: unknown, b?: unknown): unknown {
    return this.#addVerb("OPTIONS", path, a, b)
  }

  router(cfg: PlainRouter): this {
    return this.#addRoutes(fromPlainRouter(cfg, "").toRouteGroup().routes)
  }

  /** Attach Effect/plain middleware, mount sub-apps, or register routes/groups/namespaces. */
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
    if (arg2 === undefined && (isEffectMiddleware(arg1) || typeof arg1 === "function")) {
      this.#middleware.push(arg1 as Middleware | EffectMiddleware)
      return this
    }
    if (typeof arg1 === "string") {
      if (arg2 instanceof EffectHyper) {
        return this.#mountSubApp(arg2, arg1, true)
      }
      if (arg2 instanceof Hyper || isHyperBuilderLike(arg2)) {
        return this.#mountSubApp(arg2, arg1, false)
      }
      this.#inner.use(arg1, arg2 as Hyper<any> | HyperBuilderLike)
      return this
    }
    if (arg1 instanceof EffectHyper) {
      return this.#mountSubApp(arg1, "", true)
    }
    if (arg1 instanceof Hyper || isHyperBuilderLike(arg1)) {
      return this.#mountSubApp(arg1, "", false)
    }
    if (arg1 instanceof GroupBuilder) {
      return this.#addRoutes(arg1.toRouteGroup().routes)
    }
    if (isRouteGroup(arg1)) {
      return this.#addRoutes(arg1.routes)
    }
    if (isRoute(arg1)) {
      return this.#addRoutes([arg1])
    }
    if (Array.isArray(arg1) && arg1.every(isRoute)) {
      return this.#addRoutes(arg1 as readonly Route[])
    }
    if (isHyperPlugin(arg1)) {
      this.#inner.use(arg1)
      return this
    }
    if (typeof arg1 === "object" && arg1 !== null) {
      const collected: Route[] = []
      collectNamespaceRoutes(arg1 as Record<string, unknown>, collected)
      return this.#addRoutes(collected)
    }
    this.#inner.use(arg1 as UseArg)
    return this
  }

  /**
   * Mount either an `EffectHyper` or plain `Hyper` sub-app through `@hyper/core`'s fail-closed
   * `mountSubApp()` validation, preserving scoped `decorate()`, `derive()`, `before`/`after`/`onError`,
   * and `dispose` without mutating this app's `#cfg` error mappers.
   */
  #mountSubApp(
    sub: HyperBuilderLike | EffectHyper<any, any, any, any>,
    extraPrefix: string,
    isEffectSub: boolean,
  ): this {
    // Delegate validation & scoped plugin wrapping to `@hyper/core`'s fail-closed `mountSubApp`.
    const stage = new Hyper()
    const target: HyperBuilderLike = isEffectSub
      ? (sub as EffectHyper<any, any, any, any>).#inner
      : sub
    if (extraPrefix) {
      stage.use(extraPrefix, target)
    } else {
      stage.use(target)
    }
    const staged = stage.build()

    const effectSubHasOwnRuntime =
      isEffectSub && (sub as EffectHyper<any, any, any, any>).#cfg.hasOwnRuntime

    for (const p of staged.config.plugins ?? []) {
      if (isEffectSub && p.name === "@hyper/effect") {
        if (effectSubHasOwnRuntime && p.dispose !== undefined) {
          this.#inner.plugin({ name: "@hyper/effect:sub", dispose: p.dispose })
        }
        continue
      }
      this.#inner.plugin(p)
    }

    return this.#addRoutes(staged.routeList)
  }

  #addRoutes(routes: readonly Route[]): this {
    if (routes.length === 0) return this
    if (this.#middleware.length === 0) {
      this.#inner.use(routes)
      return this
    }
    const activeMws = this.#middleware.slice()
    const wrapped = routes.map((r) => {
      const fullPath = joinPaths(this.#inner.prefix, r.path)
      return applyMixedMiddleware(
        r,
        activeMws,
        fullPath,
        (fn, p, inheritedMeta) => this.#wrapInnerRunner(fn, p, inheritedMeta),
        r.path,
      )
    })
    this.#inner.use(wrapped)
    return this
  }

  #wrapInnerRunner(
    finalHandler: (ictx: InternalHandlerCtx) => unknown,
    fullPath: string,
    inheritedMeta?: Pick<EffectRouteMeta, "scopedOpts" | "ownHolder">,
  ): RouteHandler {
    const defaultOpts = makeRunOpts(this.#cfg, fullPath)
    const scopedOpts = inheritedMeta?.scopedOpts
    const ownHolder = inheritedMeta?.ownHolder
    const mergedDefaultOpts =
      scopedOpts !== undefined ? mergeRunOpts(defaultOpts, scopedOpts) : defaultOpts

    const innerRunner: RouteHandler = (
      ictx: InternalHandlerCtx,
    ): HandlerReturn | Promise<HandlerReturn> => {
      const out = finalHandler(ictx)
      if (Effect.isEffect(out)) {
        const eff = out as Effect.Effect<HandlerReturn, unknown, unknown>
        const activeEnv = getActiveEffectEnv(ictx)
        const activeFiberCtx = getActiveFiberContext(ictx)
        const effectiveOpts =
          activeEnv !== undefined ? mergeRunOpts(activeEnv.opts, scopedOpts) : mergedDefaultOpts
        const effectiveHolder = activeEnv?.holder ?? this.#holder

        if (ownHolder !== undefined && ownHolder !== effectiveHolder) {
          return runEffectWithMergedHolder(
            eff,
            ownHolder,
            activeFiberCtx,
            effectiveHolder,
            ictx,
            activeFiberCtx !== undefined && scopedOpts?.trace !== true
              ? { ...effectiveOpts, trace: false }
              : effectiveOpts,
          )
        }
        if (activeFiberCtx !== undefined) {
          return runEffectWithContext(eff, activeFiberCtx, ictx, {
            ...effectiveOpts,
            trace: scopedOpts?.trace === true,
          })
        }
        return runEffectFast(eff, effectiveHolder, ictx, effectiveOpts)
      }
      return out as HandlerReturn | Promise<HandlerReturn>
    }

    setEffectRouteMeta(innerRunner, {
      rawHandler: finalHandler,
      ...(scopedOpts !== undefined && { scopedOpts }),
      ...(ownHolder !== undefined && { ownHolder }),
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
    const built = this.#inner.build()
    return wrapBuiltAppForIsolation(
      built,
      () => this.#holder.clone(),
      () => cloneEffectConfig(this.#cfg),
    )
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

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  invoke(this: EffectHyper<Ctx, RProvided, never, E>, input: InvokeInput): Promise<InvokeResult> {
    return invoke(this.#inner, input)
  }

  toOpenAPI(cfg?: Parameters<typeof toOpenAPI>[1]): ReturnType<typeof toOpenAPI> {
    return toOpenAPI(this.#inner, cfg)
  }

  toMCPManifest(): ReturnType<typeof toMCPManifest> {
    return toMCPManifest(this.#inner)
  }

  toClientManifest(): ReturnType<typeof toClientManifest> {
    return toClientManifest(this.#inner)
  }

  /** Create an isolated test clone with its own Effect runtime lifecycle. */
  test(this: EffectHyper<Ctx, RProvided, never, E>, overrides?: TestOverrides): HyperApp {
    const skipped = overrides?.plugins?.skip?.includes("@hyper/effect") === true
    const alreadyReplaced =
      overrides?.plugins?.replace !== undefined && "@hyper/effect" in overrides.plugins.replace
    if (skipped || alreadyReplaced) {
      return testApp(this.#inner.build(), overrides)
    }
    const clonedPlugin = buildCoreEffectPlugin(this.#holder.clone(), cloneEffectConfig(this.#cfg))
    return testApp(this.#inner.build(), {
      ...overrides,
      plugins: {
        ...overrides?.plugins,
        replace: {
          ...(overrides?.plugins?.replace ?? {}),
          "@hyper/effect": clonedPlugin,
        },
      },
    })
  }

  #addVerb(method: HttpMethod, path: string, a: unknown, b?: unknown): this {
    const fullPath = joinPaths(this.#inner.prefix, path)

    if (typeof a === "string" && b === undefined) {
      if (this.#middleware.length === 0) {
        const verbKey = method.toLowerCase() as
          "get" | "post" | "put" | "patch" | "delete" | "head" | "options"
        ;(this.#inner[verbKey] as (p: string, body: string) => unknown)(path, a)
        return this
      }
      const staticRoute = new RouteBuilder(method, path).staticResponse(
        new Response(a, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      )
      return this.#addRoutes([staticRoute])
    }

    let rawOpts: EffectRouteOpts | undefined
    let rawInput: unknown
    if (b !== undefined) {
      rawOpts = a as EffectRouteOpts
      rawInput = b
    } else {
      rawInput = a
    }

    const rawHandler = normalizeEffectFn<[InternalHandlerCtx], unknown>(
      rawInput as
        ((ctx: InternalHandlerCtx) => unknown) | Effect.Effect<HandlerReturn, unknown, unknown>,
    )

    const hasBody =
      method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE"
    let builder: RouteBuilder = new RouteBuilder(
      method,
      path,
      undefined,
      hasBody ? { body: BODY_RUNTIME } : undefined,
    )

    if (rawOpts !== undefined) {
      const coreOpts = convertEffectRouteOpts(rawOpts, [])
      if (coreOpts.params) builder = builder.params(coreOpts.params)
      if (coreOpts.query) builder = builder.query(coreOpts.query)
      if (coreOpts.body) builder = builder.body(coreOpts.body)
      if (coreOpts.headers) builder = builder.headers(coreOpts.headers)
      if (coreOpts.meta) builder = builder.meta(coreOpts.meta)
      if (coreOpts.throws) builder = builder.throws(coreOpts.throws)
      if (coreOpts.errors) builder = builder.errors(coreOpts.errors)
    }

    const allMiddleware: (Middleware | EffectMiddleware)[] =
      rawOpts?.use !== undefined && rawOpts.use.length > 0
        ? [...this.#middleware, ...rawOpts.use]
        : this.#middleware.slice()

    const baseRoute = builder.handle(
      this.#wrapInnerRunner(rawHandler, fullPath) as unknown as (
        ctx: HandlerCtx,
      ) => HandlerReturn | Promise<HandlerReturn>,
    )

    const finalRoute =
      allMiddleware.length > 0
        ? applyMixedMiddleware(
            baseRoute,
            allMiddleware,
            fullPath,
            (fn, p, inheritedMeta) => this.#wrapInnerRunner(fn, p, inheritedMeta),
            path,
          )
        : baseRoute

    this.#inner.use(finalRoute)
    return this
  }
}

/** Convert `EffectRouteOpts` (allowing raw Effect Schemas) to core `RouteOpts`. */
export function convertEffectRouteOpts(
  opts: EffectRouteOpts,
  plainMws: readonly Middleware[],
): RouteOpts {
  return {
    ...(opts.params !== undefined && { params: toStandardSchema(opts.params) }),
    ...(opts.query !== undefined && { query: toStandardSchema(opts.query) }),
    ...(opts.body !== undefined && { body: toStandardSchema(opts.body) }),
    ...(opts.headers !== undefined && { headers: toStandardSchema(opts.headers) }),
    ...(opts.meta !== undefined && { meta: opts.meta }),
    ...(plainMws.length > 0 && { use: plainMws }),
    ...(opts.throws !== undefined && { throws: convertSchemaRecord(opts.throws) }),
    ...(opts.errors !== undefined && { errors: convertSchemaRecord(opts.errors) }),
  }
}

/**
 * Wrap a built `HyperApp` so `testApp(built)` / `testApp(effectHyper)` clones an isolated
 * `EffectRuntimeHolder` on `transformRoute`, while `mountSubApp(built)` (which never calls
 * `transformRoute`) still disposes the live sub-app runtime on parent shutdown.
 */
function wrapBuiltAppForIsolation<R>(
  built: HyperApp,
  cloneHolder: () => EffectRuntimeHolder<R>,
  cloneCfg: () => SharedEffectConfig,
): HyperApp {
  return {
    fetch: built.fetch,
    routes: built.routes,
    ...(built.websocket !== undefined && { websocket: built.websocket }),
    routeList: built.routeList,
    dispose: built.dispose,
    [Symbol.asyncDispose]: built[Symbol.asyncDispose],
    get config() {
      const plugins = built.config.plugins
      if (!plugins || plugins.length === 0) return built.config
      return {
        ...built.config,
        plugins: plugins.map((p) =>
          p.name === "@hyper/effect" ? makeLazyClonePlugin(p, cloneHolder, cloneCfg) : p,
        ),
      }
    },
  }
}

function makeLazyClonePlugin<R>(
  original: HyperPlugin,
  cloneHolder: () => EffectRuntimeHolder<R>,
  cloneCfg: () => SharedEffectConfig,
): HyperPlugin {
  let cloned: HyperPlugin | undefined
  const ensureCloned = (): HyperPlugin => {
    return (cloned ??= buildCoreEffectPlugin(cloneHolder(), cloneCfg()))
  }
  return {
    name: original.name,
    transformRoute: (route: Route): Route => ensureCloned().transformRoute!(route),
    ...(original.build !== undefined && {
      build: async (app: HyperApp): Promise<void> => {
        await ensureCloned().build?.(app)
      },
    }),
    dispose: async (): Promise<void> => {
      await (cloned ?? original).dispose?.()
    },
  }
}

function isRoute(x: unknown): x is Route {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof (x as Route).method === "string" &&
    typeof (x as Route).path === "string" &&
    typeof (x as Route).handler === "function" &&
    typeof (x as Route).kind === "string"
  )
}

function isRouteGroup(x: unknown): x is RouteGroup {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof (x as RouteGroup).prefix === "string" &&
    Array.isArray((x as RouteGroup).routes)
  )
}

function isHyperPlugin(x: unknown): x is HyperPlugin {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof (x as HyperPlugin).name === "string" &&
    !isRoute(x)
  )
}

function isHyperBuilderLike(x: unknown): x is HyperBuilderLike {
  return (
    typeof x === "object" &&
    x !== null &&
    (x as Record<string, unknown>)[HYPER_BUILDER_BRAND] === true &&
    typeof (x as HyperBuilderLike).build === "function"
  )
}

function collectNamespaceRoutes(ns: Record<string, unknown>, out: Route[]): void {
  for (const value of Object.values(ns)) {
    if (isRoute(value)) out.push(value)
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      collectNamespaceRoutes(value as Record<string, unknown>, out)
    }
  }
}
