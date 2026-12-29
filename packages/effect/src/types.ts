/** Shared TypeScript types for `@hyper/effect` routes, handlers, middleware, plugins, and sub-apps. */

import type {
  AppContext,
  HYPER_PLUGIN_EXTEND,
  HandlerCtx,
  HandlerReturn,
  Hyper,
  HyperBuilderLike,
  HyperOptions,
  HyperPlugin,
  InternalHandlerCtx,
  ListenOptions,
  MergeCtx,
  Middleware,
  PathParams,
  RouteMeta,
  RouteMap,
  RouteOptsCtx,
} from "@hyper/core"
import type { Server } from "bun"
import type { Effect, Layer, ManagedRuntime } from "effect"
import type { EffectErrorMap, EffectErrorMapper, EffectErrorResult } from "./errors.ts"
import type { EffectHyper } from "./hyper.ts"
import type { EffectMiddleware } from "./middleware.ts"
import type { NonEffectHandlerReturn } from "./route.ts"
import type { EffectOrStandardSchema, InferEffectOrStandard } from "./schema.ts"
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
  Ctx extends object = AppContext,
> = HandlerCtx<
  Opts extends { params: infer P } ? InferEffectOrStandard<P, PathParams<Path>> : PathParams<Path>,
  Opts extends { query: infer Q } ? InferEffectOrStandard<Q, unknown> : unknown,
  Opts extends { body: infer B } ? InferEffectOrStandard<B, unknown> : unknown,
  Opts extends { headers: infer H } ? InferEffectOrStandard<H, unknown> : unknown,
  MergeCtx<Ctx, RouteOptsCtx<Opts>>
>

/** Typed handler (or direct `Effect` value) accepted by `EffectHyper.<verb>()`. */
export type EffectVerbHandler<
  Path extends string = string,
  Opts extends EffectRouteOpts | undefined = undefined,
  Ctx extends object = AppContext,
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

/** Dual-mode plugin returned by `effectPlugin(...)` (works with `new Hyper().use(...)` and `app({ plugins })`). */
export interface EffectPlugin<R = never> extends HyperPlugin {
  <C extends object>(app: Hyper<C, RouteMap, string>): EffectHyper<C, R, never, never>
  readonly [HYPER_PLUGIN_EXTEND]: true
}

/** Covariant structural handle for mounting an `EffectHyper` sub-app without losing `RMissing` or `E`. */
export interface EffectSubApp<RMissing = never, E = never> extends HyperBuilderLike {
  readonly __effectSubApp__: {
    readonly missing: () => RMissing
    readonly error: () => E
  }
}

/** Options accepted by `hyperEffect(...)`. */
export interface HyperEffectOptions<R = never, E = unknown, Scoped extends boolean = false>
  extends HyperOptions, EffectPluginOptions<R, E, Scoped> {}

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

/** Internal shared mutable config between `effectPlugin` and `EffectHyper`. */
export interface SharedEffectConfig {
  errorMap: Record<string, EffectErrorMapper<any>>
  onError: ((error: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined) | undefined
  onDefect:
    ((defect: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined) | undefined
  hasOwnRuntime: boolean
  readonly provideRequestContext: boolean
  readonly interruptOnAbort: boolean
  readonly trace: boolean
  readonly scoped: boolean
  readonly eager: boolean
}
