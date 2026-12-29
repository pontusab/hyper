/**
 * Fluent `Hyper` builder (`new Hyper()` / `hyper()`), delegating HTTP execution
 * to `app()`, sub-app validation to `mountSubApp()`, and server lifecycle to `runtime/server.ts`.
 */

import type { Server, TLSOptions, WebSocketHandler } from "bun"
import { app, disposeApp, largestBodyLimit } from "../runtime/app.ts"
import { BODY_RUNTIME } from "../http/request.ts"
import {
  WS_RUNTIME,
  type WsRouteOpts,
  type WsServerOptions,
  type WsSocketData,
  checkWsOrigin,
  getUpgradeServer,
  negotiateSubprotocol,
} from "../http/ws.ts"
import {
  PAGE_RUNTIME,
  assertValidHtmlBundle,
  launchServer,
  readEnv,
  stopServer,
} from "@hyper/core/platform"
import { hasBody } from "../runtime/dispatch.ts"
import { type Middleware, applyMiddleware } from "../runtime/middleware.ts"
import type { HyperPlugin } from "../runtime/plugins.ts"
import type { ListenOptions, ServerDefaults, StartupMode } from "../runtime/server.ts"
import { mountSubApp } from "../runtime/sub-app.ts"
import { decorate, derive } from "../schema/context.ts"
import { ENV_PLUGIN_NAME, type EnvConfigLike, defineEnv } from "../schema/env.ts"
import type { StandardSchemaV1 } from "../schema/standard.ts"
import { DEFAULT_SECURITY, type SecurityDefaults } from "../security/defaults.ts"
import { HyperError } from "../security/error.ts"
import type { ErrorFormatter } from "../security/problem.ts"
import type {
  AppConfig,
  AppContext,
  BunDevelopmentOptions,
  BunRoutes,
  HandlerReturn,
  HtmlBundleLike,
  HttpMethod,
  HyperApp,
  PageEntry,
  PlainRouterConfig,
  Route,
  RouteGroup,
  RouteMeta,
  ValidationErrorHandler,
} from "../types.ts"
import {
  ALL_HTTP_METHODS,
  type GroupBuilderLike,
  flattenPlainRouter,
  isGroupBuilderLike,
  isRoute,
  joinPaths,
  normalizePrefix,
} from "./paths.ts"
import type { PathParams } from "./path-params.ts"
import {
  type MountHandler,
  type MountOptions,
  createMountRouteHandler,
  normalizeMountPrefix,
  resolveMountFetch,
} from "./mount.ts"
import { type HandlerCtx, RouteBuilder, applyRouteOpts } from "./route.ts"
import type {
  AttachErrorsToRouteMap,
  InferSchemaInput,
  JoinPath,
  MergeAllRoutes,
  MergeCtx,
  MergeMwCtx,
  MergeRoute,
  MergeRouteMaps,
  MergeWsRoute,
  MiddlewareCtx,
  MiddlewareErrors,
  MiddlewareListCtx,
  NormalizePrefix,
  PrefixRoutes,
  ResolveRouteOutput,
  RouteDef,
  RouteFieldInput,
  RouteMap,
  RouteOptsCtx,
  RouteOptsErrors,
  RouteParamsInput,
  RoutesFromPlainRouter,
  RoutesFromRouteArray,
  RoutesFromTypedRoute,
  WsRouteDef,
} from "./route-map.ts"

export type { MountHandler, MountOptions, PathParams, RouteDef, RouteMap, WsRouteDef }

export const VERSION: string = "1.7.6"

export interface HyperOptions<Prefix extends string = string> {
  /** Mount all routes registered on this instance under this prefix. */
  readonly prefix?: Prefix
  /** Overrides merged onto `DEFAULT_SECURITY`. */
  readonly security?: Partial<SecurityDefaults>
  /**
   * Env schema, secret paths, and source parsed once at boot.
   * Prefer `.env(schema)` when you need `ctx.env` typed from the schema.
   */
  readonly env?: EnvConfigLike
  /** Display name surfaced in startup banners and diagnostics. */
  readonly name?: string
  /** Port for Bun default-export serving and `.listen()`. Default: `Number(process.env.PORT ?? 3000)`. */
  readonly port?: number
  /** Bind hostname. Default: `"0.0.0.0"` in production, `"localhost"` otherwise. */
  readonly hostname?: string
  /** `Bun.serve` idle timeout in seconds. Default: `10`. */
  readonly idleTimeout?: number
  /** `Bun.serve` development mode (`true`, `false`, or `{ hmr, console }`). Defaults to `{ hmr: true, console: true }` outside production when `.page()` entries exist. */
  readonly development?: BunDevelopmentOptions
  /** Enable HTTP/2 in `Bun.serve` (typically paired with `tls`). */
  readonly http2?: boolean
  /** Also listen for HTTP/3 on the same port (experimental in Bun 1.5; requires `tls`). */
  readonly http3?: boolean
  /** TLS certificate and key options. */
  readonly tls?: TLSOptions
  /** Enable `SO_REUSEPORT` for multi-process scaling. */
  readonly reusePort?: boolean
  /** Native `Bun.serve` `maxRequestBodySize` in bytes. Defaults to the largest route limit. */
  readonly maxRequestBodySize?: number
  /** Custom wire formatter for all error responses (e.g. `problemJson()`). */
  readonly formatError?: ErrorFormatter
  /** Default HTTP status for schema validation failures (400–499). Default: `400`. */
  readonly validationErrorStatus?: number
  /** Pre-`onError` hook for sanitizing or mapping validation and body-parse errors. */
  readonly onValidationError?: ValidationErrorHandler
  /** Server-level WebSocket resource limits when `.ws()` routes are registered. */
  readonly websocket?: WsServerOptions
  /** Startup failure policy for `.listen()`: `"strict"` (default) or `"retry"`. */
  readonly startup?: StartupMode
}

export type { ListenOptions, StartupMode }

export type InferSchema<S, Fallback> = S extends StandardSchemaV1<unknown, infer O> ? O : Fallback

type InferEnvConfig<C> =
  C extends StandardSchemaV1<unknown, infer Out>
    ? Out
    : C extends { readonly schema: StandardSchemaV1<unknown, infer Out> }
      ? Out
      : Record<string, unknown>

export interface RouteOpts<
  P extends StandardSchemaV1 | undefined = StandardSchemaV1 | undefined,
  Q extends StandardSchemaV1 | undefined = StandardSchemaV1 | undefined,
  B extends StandardSchemaV1 | undefined = StandardSchemaV1 | undefined,
  H extends StandardSchemaV1 | undefined = StandardSchemaV1 | undefined,
> {
  readonly params?: P
  readonly query?: Q
  readonly body?: B
  readonly headers?: H
  readonly meta?: RouteMeta
  readonly use?: readonly Middleware[]
  readonly responses?: Record<number, StandardSchemaV1>
  readonly bodyLimitBytes?: number
  readonly rawBody?: boolean
  readonly throws?: Record<number, StandardSchemaV1>
  readonly errors?: Record<string, StandardSchemaV1>
}

export type VerbHandler<
  Path extends string,
  Opts extends RouteOpts | undefined,
  Ctx extends object,
  Out extends HandlerReturn = HandlerReturn,
> = (
  ctx: HandlerCtx<
    Opts extends { readonly params: infer P } ? InferSchema<P, PathParams<Path>> : PathParams<Path>,
    Opts extends { readonly query: infer Q } ? InferSchema<Q, unknown> : unknown,
    Opts extends { readonly body: infer B } ? InferSchema<B, unknown> : unknown,
    Opts extends { readonly headers: infer H } ? InferSchema<H, unknown> : unknown,
    MergeCtx<Ctx, RouteOptsCtx<Opts>>
  >,
) => Promise<Out> | Out

type WithVerb<
  Ctx extends object,
  Routes extends RouteMap,
  Prefix extends string,
  AppErrs,
  MwCtx,
  M extends HttpMethod,
  Path extends string,
  Opts,
  Out,
> = Hyper<
  Ctx,
  MergeRoute<
    Routes,
    JoinPath<Prefix, Path>,
    M,
    RouteDef<
      RouteParamsInput<Path, Opts>,
      RouteFieldInput<Opts, "query">,
      RouteFieldInput<Opts, "body">,
      RouteFieldInput<Opts, "headers">,
      ResolveRouteOutput<
        Out,
        Opts extends { readonly responses: infer R } ? R : unknown,
        AppErrs | RouteOptsErrors<Opts>
      >
    >
  >,
  Prefix,
  AppErrs,
  MwCtx
>

type WsServerMsg<R, Out> = R extends StandardSchemaV1
  ? InferSchema<R, unknown>
  : [Exclude<Awaited<Out>, void | undefined | null>] extends [never]
    ? unknown
    : Exclude<Awaited<Out>, void | undefined | null>

type WithStaticVerb<
  Ctx extends object,
  Routes extends RouteMap,
  Prefix extends string,
  AppErrs,
  MwCtx,
  M extends HttpMethod,
  Path extends string,
> = Hyper<
  Ctx,
  MergeRoute<
    Routes,
    JoinPath<Prefix, Path>,
    M,
    RouteDef<PathParams<Path>, unknown, unknown, unknown, string | AppErrs>
  >,
  Prefix,
  AppErrs,
  MwCtx
>

type WithAllVerbs<
  Ctx extends object,
  Routes extends RouteMap,
  Prefix extends string,
  AppErrs,
  MwCtx,
  Path extends string,
  Opts,
  Out,
> = Hyper<
  Ctx,
  MergeAllRoutes<
    Routes,
    JoinPath<Prefix, Path>,
    RouteDef<
      RouteParamsInput<Path, Opts>,
      RouteFieldInput<Opts, "query">,
      RouteFieldInput<Opts, "body">,
      RouteFieldInput<Opts, "headers">,
      ResolveRouteOutput<
        Out,
        Opts extends { readonly responses: infer R } ? R : unknown,
        AppErrs | RouteOptsErrors<Opts>
      >
    >
  >,
  Prefix,
  AppErrs,
  MwCtx
>

type WithAllStaticVerbs<
  Ctx extends object,
  Routes extends RouteMap,
  Prefix extends string,
  AppErrs,
  MwCtx,
  Path extends string,
> = Hyper<
  Ctx,
  MergeAllRoutes<
    Routes,
    JoinPath<Prefix, Path>,
    RouteDef<PathParams<Path>, unknown, unknown, unknown, string | AppErrs>
  >,
  Prefix,
  AppErrs,
  MwCtx
>

export type UseArg =
  | HyperBuilderLike
  | GroupBuilderLike
  | RouteGroup
  | Route
  | readonly Route[]
  | (HyperPlugin & { readonly [HYPER_PLUGIN_EXTEND]?: never })
  | Middleware
  | Record<string, unknown>

export const HYPER_BUILDER_BRAND = "__hyperBuilder__" as const

export const HYPER_PLUGIN_EXTEND: unique symbol = Symbol.for("@hyper/core/plugin-extend")

export interface HyperBuilderLike {
  readonly [HYPER_BUILDER_BRAND]: true
  build(): HyperApp
}

export interface HyperPluginExtension<In, Out> {
  (app: In): Out
  readonly [HYPER_PLUGIN_EXTEND]: true
}

/**
 * Typed context-widening builder extension.
 * Preserves existing `Ctx`, `Routes`, and `Prefix` type parameters through `.use(ext)`.
 */
export interface HyperContextExtension<Added extends object> {
  <C extends AppContext, R extends RouteMap = {}, P extends string = string>(
    app: Hyper<C, R, P>,
  ): Hyper<C & Added, R, P>
  readonly [HYPER_PLUGIN_EXTEND]: true
  readonly __hyperAddedCtx?: Added
}

const BODY_CAPS = { body: BODY_RUNTIME } as const
const WS_CAPS = { ws: WS_RUNTIME } as const

export class Hyper<
  Ctx extends object = AppContext,
  Routes extends RouteMap = {},
  const Prefix extends string = "",
  AppErrs = never,
  MwCtx = never,
> implements HyperBuilderLike {
  readonly __hyperBuilder__ = true as const
  declare readonly __hyperRoutes?: Routes
  declare readonly __hyperAppErrors?: AppErrs
  readonly #prefix: string
  readonly #options: HyperOptions
  readonly #routes: Route[] = []
  readonly #pages: PageEntry[] = []
  readonly #plugins: HyperPlugin[] = []
  readonly #middleware: Middleware[] = []
  #securityOverrides: Partial<SecurityDefaults>
  #built: HyperApp | undefined
  #builtFetch: ((req: Request, server?: unknown) => Response | Promise<Response>) | undefined
  #server: Server<unknown> | undefined
  #closePromise: Promise<void> | undefined
  #listenGen = 0

  constructor(opts: HyperOptions<Prefix> = {}) {
    this.#options = opts
    this.#prefix = normalizePrefix(opts.prefix ?? "")
    this.#securityOverrides = opts.security ? { ...opts.security } : {}
    if (opts.env) this.#plugins.push(defineEnv(opts.env))
  }

  get prefix(): string {
    return this.#prefix
  }

  get server(): Server<unknown> | undefined {
    return this.#server
  }

  get name(): string {
    return this.#options.name ?? "hyper"
  }

  get routeList(): readonly Route[] {
    return this.build().routeList
  }

  get pageList(): readonly PageEntry[] {
    return this.build().pageList
  }

  get routes(): BunRoutes {
    return this.build().routes
  }

  get websocket(): WebSocketHandler<WsSocketData> | undefined {
    return this.build().websocket
  }

  readonly fetch: (req: Request, server?: unknown) => Response | Promise<Response> = (
    req,
    server,
  ) => (this.#builtFetch ?? this.build().fetch)(req, server)

  get port(): number {
    return this.#options.port ?? Number(readEnv("PORT") ?? 3000)
  }

  get hostname(): string {
    return (
      this.#options.hostname ?? (readEnv("NODE_ENV") === "production" ? "0.0.0.0" : "localhost")
    )
  }

  get idleTimeout(): number {
    return this.#options.idleTimeout ?? 10
  }

  get maxRequestBodySize(): number {
    return this.#options.maxRequestBodySize ?? largestBodyLimit(this.build())
  }

  get reusePort(): boolean | undefined {
    return this.#options.reusePort
  }

  get http2(): boolean | undefined {
    return this.#options.http2
  }

  get http3(): boolean | undefined {
    return this.#options.http3
  }

  get tls(): TLSOptions | undefined {
    return this.#options.tls
  }

  get development(): BunDevelopmentOptions | undefined {
    if (this.#options.development !== undefined) return this.#options.development
    if (this.#pages.length > 0 && readEnv("NODE_ENV") !== "production") {
      return { hmr: true, console: true }
    }
    return undefined
  }

  /**
   * Mount a statically-imported Bun `HTMLBundle` (`import index from "./web/index.html"`)
   * directly onto `Bun.serve({ routes })` for zero-config React/TSX bundling, HMR, and
   * single-binary (`$bunfs`) compilation.
   *
   * API routes always take precedence over wildcard page fallbacks like `"/*"`.
   */
  page(path: string, bundle: HtmlBundleLike): this {
    this.#invalidate()
    if (this.#middleware.length > 0) {
      throw new Error(
        `Hyper.page("${path}"): cannot register \`.page()\` after instance middleware. ` +
          "Why: Bun `HTMLBundle` pages execute natively in `Bun.serve` and cannot run Hyper request middleware. " +
          "Fix: register `.page()` before `.use(middleware)`, or mount API routes with middleware under `/api/*`.",
      )
    }
    assertValidHtmlBundle(path, bundle)
    this.#pages.push({ path: joinPaths(this.#prefix, path), bundle, runtime: PAGE_RUNTIME })
    return this
  }

  get<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: VerbHandler<Path, undefined, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "GET", Path, undefined, Out>
  get<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "GET", Path, O, Out>
  get<Path extends string>(
    path: Path,
    body: string,
  ): WithStaticVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "GET", Path>
  get(path: string, a: unknown, b?: unknown): unknown {
    return this.#addRoute("GET", path, a, b)
  }

  post<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: VerbHandler<Path, undefined, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "POST", Path, undefined, Out>
  post<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "POST", Path, O, Out>
  post<Path extends string>(
    path: Path,
    body: string,
  ): WithStaticVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "POST", Path>
  post(path: string, a: unknown, b?: unknown): unknown {
    return this.#addRoute("POST", path, a, b)
  }

  put<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: VerbHandler<Path, undefined, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "PUT", Path, undefined, Out>
  put<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "PUT", Path, O, Out>
  put<Path extends string>(
    path: Path,
    body: string,
  ): WithStaticVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "PUT", Path>
  put(path: string, a: unknown, b?: unknown): unknown {
    return this.#addRoute("PUT", path, a, b)
  }

  patch<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: VerbHandler<Path, undefined, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "PATCH", Path, undefined, Out>
  patch<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "PATCH", Path, O, Out>
  patch<Path extends string>(
    path: Path,
    body: string,
  ): WithStaticVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "PATCH", Path>
  patch(path: string, a: unknown, b?: unknown): unknown {
    return this.#addRoute("PATCH", path, a, b)
  }

  delete<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: VerbHandler<Path, undefined, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "DELETE", Path, undefined, Out>
  delete<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "DELETE", Path, O, Out>
  delete<Path extends string>(
    path: Path,
    body: string,
  ): WithStaticVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "DELETE", Path>
  delete(path: string, a: unknown, b?: unknown): unknown {
    return this.#addRoute("DELETE", path, a, b)
  }

  head<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: VerbHandler<Path, undefined, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "HEAD", Path, undefined, Out>
  head<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "HEAD", Path, O, Out>
  head<Path extends string>(
    path: Path,
    body: string,
  ): WithStaticVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "HEAD", Path>
  head(path: string, a: unknown, b?: unknown): unknown {
    return this.#addRoute("HEAD", path, a, b)
  }

  options<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: VerbHandler<Path, undefined, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "OPTIONS", Path, undefined, Out>
  options<
    Path extends string,
    const O extends RouteOpts,
    Out extends HandlerReturn = HandlerReturn,
  >(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "OPTIONS", Path, O, Out>
  options<Path extends string>(
    path: Path,
    body: string,
  ): WithStaticVerb<Ctx, Routes, Prefix, AppErrs, MwCtx, "OPTIONS", Path>
  options(path: string, a: unknown, b?: unknown): unknown {
    return this.#addRoute("OPTIONS", path, a, b)
  }

  /** Register the same handler across all 7 HTTP methods (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`). */
  all<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: VerbHandler<Path, undefined, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithAllVerbs<Ctx, Routes, Prefix, AppErrs, MwCtx, Path, undefined, Out>
  all<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, MergeCtx<Ctx, MwCtx>, Out>,
  ): WithAllVerbs<Ctx, Routes, Prefix, AppErrs, MwCtx, Path, O, Out>
  all<Path extends string>(
    path: Path,
    body: string,
  ): WithAllStaticVerbs<Ctx, Routes, Prefix, AppErrs, MwCtx, Path>
  all(path: string, a: unknown, b?: unknown): unknown {
    for (const method of ALL_HTTP_METHODS) {
      this.#addRoute(method, path, a, b)
    }
    return this
  }

  /**
   * Mount any WinterCG Fetch handler `(req) => Response` or `{ fetch(req) }` under `prefix`.
   * Runs Hyper's middleware, body size caps (`rawBody`), security headers, `server` header
   * stripping, error sanitization, and `clientIp()` propagation uniformly across `fetch()` and `.listen()`.
   */
  mount(prefix: string, handler: MountHandler, opts?: MountOptions): this {
    const normPrefix = normalizeMountPrefix(prefix)
    const fetchFn = resolveMountFetch(handler)
    const stripPrefix = opts?.stripPrefix ?? true
    const routeMeta: RouteMeta = {
      internal: true,
      ...opts?.meta,
      ...(opts?.timeoutMs !== undefined && { timeoutMs: opts.timeoutMs }),
    }
    const routeOpts: RouteOpts = {
      rawBody: true,
      meta: routeMeta,
      ...(opts?.use !== undefined && { use: opts.use }),
      ...(opts?.bodyLimitBytes !== undefined && { bodyLimitBytes: opts.bodyLimitBytes }),
    }

    const exactHandler = createMountRouteHandler(fetchFn, stripPrefix, true)
    const wildHandler = createMountRouteHandler(fetchFn, stripPrefix, false)
    const wildPath = normPrefix === "/" ? "/*" : `${normPrefix}/*`
    const trailingFullPath = normPrefix === "/" && this.#prefix !== "" ? `${this.#prefix}/` : null

    for (const method of ALL_HTTP_METHODS) {
      this.#addRoute(method, normPrefix, routeOpts, exactHandler)
      if (normPrefix !== "/") {
        this.#addRoute(method, `${normPrefix}/`, routeOpts, exactHandler)
      } else if (trailingFullPath !== null) {
        this.#addRouteWithFullPath(method, trailingFullPath, routeOpts, exactHandler)
      }
      this.#addRoute(method, wildPath, routeOpts, wildHandler)
    }
    return this
  }

  /** Register a WebSocket route with middleware, schema validation, and default CSWSH Origin checks. */
  ws<
    Path extends string,
    P extends StandardSchemaV1 | undefined = undefined,
    Q extends StandardSchemaV1 | undefined = undefined,
    H extends StandardSchemaV1 | undefined = undefined,
    M extends StandardSchemaV1 | undefined = undefined,
    R extends StandardSchemaV1 | undefined = undefined,
    Out = unknown,
    const Use extends readonly Middleware[] | undefined = undefined,
  >(
    path: Path,
    opts: WsRouteOpts<
      P,
      Q,
      H,
      M,
      InferSchema<P, PathParams<Path>>,
      InferSchema<Q, unknown>,
      InferSchema<H, unknown>,
      InferSchema<M, string | Buffer>,
      MergeCtx<MergeCtx<Ctx, MwCtx>, MiddlewareListCtx<NoInfer<Use>>>,
      R,
      Out,
      Use
    >,
  ): Hyper<
    Ctx,
    MergeWsRoute<
      Routes,
      JoinPath<Prefix, Path>,
      WsRouteDef<
        P extends StandardSchemaV1 ? InferSchemaInput<P, PathParams<Path>> : PathParams<Path>,
        Q extends StandardSchemaV1 ? InferSchemaInput<Q, unknown> : unknown,
        H extends StandardSchemaV1 ? InferSchemaInput<H, unknown> : unknown,
        M extends StandardSchemaV1 ? InferSchemaInput<M, string | Buffer> : string | Buffer,
        WsServerMsg<R, Out>
      >
    >,
    Prefix,
    AppErrs,
    MwCtx
  > {
    this.#invalidate()
    const fullPath = joinPaths(this.#prefix, path)
    let builder: RouteBuilder = new RouteBuilder("GET", fullPath, undefined, WS_CAPS)

    if (opts.params) builder = builder.params(opts.params)
    if (opts.query) builder = builder.query(opts.query)
    if (opts.headers) builder = builder.headers(opts.headers)
    if (opts.use) for (const mw of opts.use) builder = builder.use(mw)
    builder = builder.meta({ internal: true, ...opts.meta })

    const allowedOrigins = opts.allowedOrigins ? new Set(opts.allowedOrigins) : null
    const allowAnyOrigin = opts.allowAnyOrigin === true
    const messageSchema = opts.message ?? null
    const subprotocols = opts.subprotocols

    const handler = ({ req, params, query, headers, ctx }: HandlerCtx): Response => {
      checkWsOrigin(req, allowedOrigins, allowAnyOrigin)
      const upgradeServer = getUpgradeServer(req)
      if (!upgradeServer) {
        throw new HyperError({
          status: 426,
          code: "ws_upgrade_required",
          message: "WebSocket upgrade required.",
          why: "This endpoint requires a WebSocket upgrade via Bun.serve.",
          fix: "Connect with a WebSocket client to a live server started via `.listen()` or `Bun.serve`.",
        })
      }

      const protocol = negotiateSubprotocol(req, subprotocols)
      const data: WsSocketData = {
        req,
        params: params as Record<string, string>,
        query,
        headers,
        ctx,
        messageSchema,
        maxJsonDepth: this.#securityOverrides.maxJsonDepth ?? DEFAULT_SECURITY.maxJsonDepth,
        rejectProtoKeys:
          this.#securityOverrides.rejectProtoKeys ?? DEFAULT_SECURITY.rejectProtoKeys,
        ...(opts.open && { open: opts.open as NonNullable<WsSocketData["open"]> }),
        ...(opts.onMessage && {
          onMessage: opts.onMessage as NonNullable<WsSocketData["onMessage"]>,
        }),
        ...(opts.drain && { drain: opts.drain as NonNullable<WsSocketData["drain"]> }),
        ...(opts.close && { close: opts.close as NonNullable<WsSocketData["close"]> }),
        ...(opts.error && { error: opts.error as NonNullable<WsSocketData["error"]> }),
      }

      const upgraded = upgradeServer.upgrade(req, {
        data,
        ...(protocol !== undefined && { headers: { "sec-websocket-protocol": protocol } }),
      })
      if (!upgraded) {
        throw new HyperError({
          status: 426,
          code: "ws_upgrade_required",
          message: "WebSocket upgrade failed.",
          why: "The request did not include valid WebSocket upgrade headers.",
          fix: "Connect using a standard WebSocket client (`new WebSocket(...)`).",
        })
      }
      return new Response(null, { status: 204 })
    }

    this.#routes.push(applyMiddleware(builder.handle(handler), this.#middleware.slice(), fullPath))
    return this as unknown as Hyper<
      Ctx,
      MergeWsRoute<
        Routes,
        JoinPath<Prefix, Path>,
        WsRouteDef<
          P extends StandardSchemaV1 ? InferSchemaInput<P, PathParams<Path>> : PathParams<Path>,
          Q extends StandardSchemaV1 ? InferSchemaInput<Q, unknown> : unknown,
          H extends StandardSchemaV1 ? InferSchemaInput<H, unknown> : unknown,
          M extends StandardSchemaV1 ? InferSchemaInput<M, string | Buffer> : string | Buffer,
          WsServerMsg<R, Out>
        >
      >,
      Prefix,
      AppErrs,
      MwCtx
    >
  }

  router<const T extends PlainRouterConfig>(
    cfg: T,
  ): Hyper<
    Ctx,
    MergeRouteMaps<Routes, AttachErrorsToRouteMap<RoutesFromPlainRouter<T, Prefix>, AppErrs>>,
    Prefix,
    AppErrs,
    MwCtx
  > {
    this.#invalidate()
    return this.#useRoutes(flattenPlainRouter(cfg, "")) as unknown as Hyper<
      Ctx,
      MergeRouteMaps<Routes, AttachErrorsToRouteMap<RoutesFromPlainRouter<T, Prefix>, AppErrs>>,
      Prefix,
      AppErrs,
      MwCtx
    >
  }

  use<Mw extends Middleware>(
    mw: Mw,
  ): Hyper<
    Ctx,
    Routes,
    Prefix,
    AppErrs | MiddlewareErrors<Mw>,
    MergeMwCtx<MwCtx, MiddlewareCtx<Mw>>
  >
  use<Added extends object>(
    ext: HyperContextExtension<Added>,
  ): Hyper<Ctx & Added, Routes, Prefix, AppErrs, MwCtx>
  use<Out extends HyperBuilderLike>(
    ext: (app: Hyper<Ctx, Routes, Prefix, AppErrs, MwCtx>) => Out,
  ): Out
  use<
    SubCtx extends object,
    SubRoutes extends RouteMap,
    SubPrefix extends string,
    SubErrs = never,
    SubMwCtx = never,
  >(
    sub: Hyper<SubCtx, SubRoutes, SubPrefix, SubErrs, SubMwCtx>,
  ): Hyper<
    Ctx,
    MergeRouteMaps<Routes, AttachErrorsToRouteMap<PrefixRoutes<Prefix, SubRoutes>, AppErrs>>,
    Prefix,
    AppErrs,
    MwCtx
  >
  use<
    MountPrefix extends string,
    SubCtx extends object,
    SubRoutes extends RouteMap,
    SubPrefix extends string,
    SubErrs = never,
    SubMwCtx = never,
  >(
    prefix: MountPrefix,
    sub: Hyper<SubCtx, SubRoutes, SubPrefix, SubErrs, SubMwCtx>,
  ): Hyper<
    Ctx,
    MergeRouteMaps<
      Routes,
      AttachErrorsToRouteMap<PrefixRoutes<JoinPath<Prefix, MountPrefix>, SubRoutes>, AppErrs>
    >,
    Prefix,
    AppErrs,
    MwCtx
  >
  use(prefix: string, sub: HyperBuilderLike): this
  use<GRoutes extends RouteMap>(
    group: GroupBuilderLike<GRoutes>,
  ): Hyper<
    Ctx,
    MergeRouteMaps<Routes, AttachErrorsToRouteMap<PrefixRoutes<Prefix, GRoutes>, AppErrs>>,
    Prefix,
    AppErrs,
    MwCtx
  >
  use<R extends Route>(
    route: R,
  ): Hyper<
    Ctx,
    MergeRouteMaps<Routes, AttachErrorsToRouteMap<RoutesFromTypedRoute<R, Prefix>, AppErrs>>,
    Prefix,
    AppErrs,
    MwCtx
  >
  use<const R extends readonly Route[]>(
    routes: R,
  ): Hyper<
    Ctx,
    MergeRouteMaps<Routes, AttachErrorsToRouteMap<RoutesFromRouteArray<R, Prefix>, AppErrs>>,
    Prefix,
    AppErrs,
    MwCtx
  >
  use(arg: UseArg): this
  use(arg1: unknown, arg2?: unknown): unknown {
    if (arg2 === undefined && isPluginExtension(arg1)) return arg1(this)
    this.#invalidate()

    if (typeof arg1 === "string") {
      if (!(arg2 instanceof Hyper) && !isHyperBuilderLike(arg2)) {
        throw new Error("Hyper.use(prefix, sub): the second argument must be a Hyper instance.")
      }
      return this.#useSubApp(arg2, normalizePrefix(arg1))
    }

    const arg = arg1
    if (arg instanceof Hyper || isHyperBuilderLike(arg)) return this.#useSubApp(arg, "")
    if (isGroupBuilderLike(arg)) return this.#useGroup(arg.toRouteGroup())
    if (isRouteGroup(arg)) return this.#useGroup(arg)
    if (isRoute(arg)) return this.#useRoutes([arg])
    if (Array.isArray(arg) && arg.every(isRoute)) return this.#useRoutes(arg as readonly Route[])
    if (isHyperPlugin(arg)) {
      this.#plugins.push(arg)
      return this
    }
    if (typeof arg === "function") {
      this.#middleware.push(arg as Middleware)
      return this
    }
    if (typeof arg === "object" && arg !== null) {
      return this.#useNamespace(arg as Record<string, unknown>)
    }

    throw new Error(
      "Hyper.use: unsupported argument. Accepts Hyper sub-app, GroupBuilder, RouteGroup, Route(s), HyperPlugin, Middleware, or ESM namespace.",
    )
  }

  plugin(p: HyperPlugin): this {
    this.#invalidate()
    this.#plugins.push(p)
    return this
  }

  /** Attach static context constructed once at boot (widens `Ctx` for downstream routes). */
  decorate<A extends object>(
    factory: (env?: unknown) => A | Promise<A>,
  ): Hyper<Ctx & Readonly<A>, Routes, Prefix, AppErrs, MwCtx> {
    this.#invalidate()
    this.#plugins.push(decorate(factory))
    return this as unknown as Hyper<Ctx & Readonly<A>, Routes, Prefix, AppErrs, MwCtx>
  }

  /** Attach per-request context derivation run before route handlers (widens `Ctx`). */
  derive<A extends object>(
    factory: (args: {
      readonly ctx: Ctx
      readonly env?: unknown
      readonly req: Request
    }) => A | Promise<A>,
  ): Hyper<Ctx & Readonly<A>, Routes, Prefix, AppErrs, MwCtx> {
    this.#invalidate()
    this.#plugins.push(derive(factory))
    return this as unknown as Hyper<Ctx & Readonly<A>, Routes, Prefix, AppErrs, MwCtx>
  }

  /**
   * Declare env schema parsed at boot; replaces any prior `.env()` configuration.
   * On Cloudflare Workers, the same schema validates the Worker `env` object and
   * exposes the parsed result as `ctx.env`.
   */
  env<const C extends EnvConfigLike>(
    cfg: C,
  ): Hyper<Ctx & { readonly env: InferEnvConfig<C> }, Routes, Prefix, AppErrs, MwCtx> {
    this.#invalidate()
    const idx = this.#plugins.findIndex((p) => p.name === ENV_PLUGIN_NAME)
    const plugin = defineEnv(cfg)
    if (idx >= 0) this.#plugins[idx] = plugin
    else this.#plugins.unshift(plugin)
    return this as unknown as Hyper<
      Ctx & { readonly env: InferEnvConfig<C> },
      Routes,
      Prefix,
      AppErrs,
      MwCtx
    >
  }

  security(overrides: Partial<SecurityDefaults>): this {
    this.#invalidate()
    this.#securityOverrides = { ...this.#securityOverrides, ...overrides }
    return this
  }

  build(): HyperApp {
    if (this.#built) return this.#built
    const config: AppConfig = {
      routes: this.#routes,
      ...(this.#pages.length > 0 && { pages: this.#pages }),
      plugins: this.#plugins,
      ...(this.#options.formatError && { formatError: this.#options.formatError }),
      ...(this.#options.validationErrorStatus !== undefined && {
        validationErrorStatus: this.#options.validationErrorStatus,
      }),
      ...(this.#options.onValidationError && {
        onValidationError: this.#options.onValidationError,
      }),
      ...(this.#options.websocket && { websocket: this.#options.websocket }),
      security: this.#securityOverrides,
    }
    this.#built = app(config)
    this.#builtFetch = this.#built.fetch
    return this.#built
  }

  /** Boot env and plugins eagerly; rejects with the original error on failure. */
  ready(): Promise<void> {
    return this.build().ready()
  }

  // Kept off the prototype so Bun's default-export server auto-serves `export default new Hyper()...`
  // instead of mistaking the instance for an already-running `Bun.Server`.
  declare stop?: (drain?: boolean) => Promise<void>

  listen(portOrOpts?: number | ListenOptions): this & { stop(drain?: boolean): Promise<void> } {
    if (this.#server !== undefined) {
      throw new Error("Hyper.listen: server is already listening; call close() first.")
    }
    const built = this.build()
    if (readEnv("HYPER_SKIP_LISTEN")) {
      return this as this & { stop(drain?: boolean): Promise<void> }
    }
    const opts: ListenOptions =
      typeof portOrOpts === "number" ? { port: portOrOpts } : (portOrOpts ?? {})
    const gen = ++this.#listenGen
    launchServer({
      owner: this,
      built,
      defaults: this.#serverDefaults(),
      opts,
      startup: opts.startup ?? this.#options.startup ?? "strict",
      isActive: () => this.#listenGen === gen,
      onServer: (server) => {
        this.#server = server
      },
    })
    this.stop = (drain = true) => this.close(drain)
    return this as this & { stop(drain?: boolean): Promise<void> }
  }

  close(drain = true, drainLimitMs?: number): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#listenGen++
    const s = this.#server
    const built = this.#built
    delete this.stop
    this.#server = undefined
    this.#built = undefined
    this.#builtFetch = undefined
    const deadline = drain && drainLimitMs !== undefined ? Date.now() + drainLimitMs : undefined
    const run = async (): Promise<void> => {
      await stopServer(this, s, drain, drainLimitMs)
      if (built !== undefined) {
        const remaining = deadline !== undefined ? Math.max(0, deadline - Date.now()) : undefined
        await disposeApp(built, drain, remaining)
      }
    }
    const p = run().finally(() => {
      if (this.#closePromise === p) this.#closePromise = undefined
    })
    this.#closePromise = p
    return p
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  #serverDefaults(): ServerDefaults {
    return {
      name: this.name,
      version: VERSION,
      ...(this.#options.port !== undefined && { port: this.#options.port }),
      ...(this.#options.hostname !== undefined && { hostname: this.#options.hostname }),
      ...(this.#options.idleTimeout !== undefined && { idleTimeout: this.#options.idleTimeout }),
      ...(this.#options.development !== undefined && { development: this.#options.development }),
      ...(this.#options.http2 !== undefined && { http2: this.#options.http2 }),
      ...(this.#options.http3 !== undefined && { http3: this.#options.http3 }),
      ...(this.#options.tls !== undefined && { tls: this.#options.tls }),
      ...(this.#options.reusePort !== undefined && { reusePort: this.#options.reusePort }),
      ...(this.#options.maxRequestBodySize !== undefined && {
        maxRequestBodySize: this.#options.maxRequestBodySize,
      }),
      ...(this.#options.websocket !== undefined && { websocket: this.#options.websocket }),
      ...(this.#securityOverrides.bodyLimitBytes !== undefined && {
        bodyLimitBytes: this.#securityOverrides.bodyLimitBytes,
      }),
    }
  }

  #invalidate(): void {
    this.#listenGen++
    this.#built = undefined
    this.#builtFetch = undefined
  }

  #addRoute(
    method: HttpMethod,
    path: string,
    optsOrHandler: unknown,
    maybeHandler?: unknown,
  ): this {
    return this.#addRouteWithFullPath(
      method,
      joinPaths(this.#prefix, path),
      optsOrHandler,
      maybeHandler,
    )
  }

  #addRouteWithFullPath(
    method: HttpMethod,
    fullPath: string,
    optsOrHandler: unknown,
    maybeHandler?: unknown,
  ): this {
    this.#invalidate()

    if (typeof optsOrHandler === "string" && maybeHandler === undefined) {
      const r = this.#verbBuilder(method, fullPath, false).staticResponse(
        new Response(optsOrHandler, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      )
      this.#routes.push(
        this.#middleware.length > 0 ? applyMiddleware(r, this.#middleware.slice(), fullPath) : r,
      )
      return this
    }

    const opts = maybeHandler !== undefined ? (optsOrHandler as RouteOpts) : undefined
    const handler = (maybeHandler ?? optsOrHandler) as (
      ctx: HandlerCtx,
    ) => HandlerReturn | Promise<HandlerReturn>

    let builder: RouteBuilder = this.#verbBuilder(method, fullPath, opts?.rawBody === true)
    if (opts) builder = applyRouteOpts(builder, opts)

    // Instance middleware wraps route middleware so app-wide guards run before route-level middleware.
    const builtRoute = builder.handle(handler)
    this.#routes.push(
      this.#middleware.length > 0
        ? applyMiddleware(builtRoute, this.#middleware.slice(), fullPath)
        : builtRoute,
    )
    return this
  }

  #verbBuilder(method: HttpMethod, path: string, rawBody: boolean): RouteBuilder {
    return new RouteBuilder(
      method,
      path,
      undefined,
      hasBody(method) || rawBody ? BODY_CAPS : undefined,
    )
  }

  #useSubApp(sub: HyperBuilderLike, extraPrefix: string): this {
    const mounted = mountSubApp(
      sub.build(),
      joinPaths(this.#prefix, extraPrefix),
      this.#middleware.slice(),
      joinPaths,
    )
    if (mounted.rootPlugins.length > 0) this.#plugins.push(...mounted.rootPlugins)
    this.#routes.push(...mounted.routes)
    if (mounted.pages.length > 0) this.#pages.push(...mounted.pages)
    return this
  }

  #useGroup(g: RouteGroup): this {
    return this.#useRoutes(g.routes)
  }

  #useRoutes(routes: readonly Route[]): this {
    for (const r of routes) this.#routes.push(this.#prefixAndWrap(r, ""))
    return this
  }

  #useNamespace(ns: Record<string, unknown>): this {
    for (const value of Object.values(ns)) {
      if (isRoute(value)) this.#routes.push(this.#prefixAndWrap(value, ""))
      else if (value && typeof value === "object" && !Array.isArray(value)) {
        this.#useNamespace(value as Record<string, unknown>)
      }
    }
    return this
  }

  #prefixAndWrap(r: Route, extra: string): Route {
    const combined = joinPaths(joinPaths(this.#prefix, extra), r.path)
    return applyMiddleware(r, this.#middleware.slice(), combined)
  }
}

export function hyper<const Prefix extends string = "">(
  opts?: HyperOptions<Prefix>,
): Hyper<AppContext, {}, NormalizePrefix<Prefix>> {
  return new Hyper(opts) as unknown as Hyper<AppContext, {}, NormalizePrefix<Prefix>>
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

function isPluginExtension<T>(x: unknown): x is HyperPluginExtension<T, unknown> {
  return (
    typeof x === "function" &&
    HYPER_PLUGIN_EXTEND in x &&
    (x as unknown as Record<PropertyKey, unknown>)[HYPER_PLUGIN_EXTEND] === true
  )
}
