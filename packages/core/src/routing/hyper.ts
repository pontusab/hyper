/**
 * Fluent `Hyper` builder (`new Hyper()` / `hyper()`), delegating HTTP execution
 * to `app()`, sub-app validation to `mountSubApp()`, and server lifecycle to `runtime/server.ts`.
 */

import type { Server, TLSOptions, WebSocketHandler } from "bun"
import { largestBodyLimit } from "../adapters/bun.ts"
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
import { app } from "../runtime/app.ts"
import { hasBody } from "../runtime/dispatch.ts"
import { type Middleware, applyMiddleware } from "../runtime/middleware.ts"
import type { HyperPlugin } from "../runtime/plugins.ts"
import { type ListenOptions, startServer, stopServer } from "../runtime/server.ts"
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
  BunRoutes,
  HandlerReturn,
  HttpMethod,
  HyperApp,
  PlainRouterConfig,
  Route,
  RouteGroup,
  RouteMeta,
} from "../types.ts"
import { GroupBuilder, fromPlainRouter, isRoute, joinPaths, normalizePrefix } from "./group.ts"
import { type HandlerCtx, RouteBuilder } from "./route.ts"

export const VERSION: string = "1.5.0"

export interface HyperOptions {
  /** Mount all routes registered on this instance under this prefix. */
  readonly prefix?: string
  /** Overrides merged onto `DEFAULT_SECURITY`. */
  readonly security?: Partial<SecurityDefaults>
  /** Env schema, secret paths, and source parsed once at boot. */
  readonly env?: EnvConfigLike
  /** Display name surfaced in startup banners and diagnostics. */
  readonly name?: string
  /** Port for Bun default-export serving and `.listen()`. Default: `Number(process.env.PORT ?? 3000)`. */
  readonly port?: number
  /** Bind hostname. Default: `"0.0.0.0"` in production, `"localhost"` otherwise. */
  readonly hostname?: string
  /** `Bun.serve` idle timeout in seconds. Default: `10`. */
  readonly idleTimeout?: number
  /** `Bun.serve` development flag. */
  readonly development?: boolean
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
  /** Server-level WebSocket resource limits when `.ws()` routes are registered. */
  readonly websocket?: WsServerOptions
}

export type { ListenOptions }

type _ParamChar =
  | "a"
  | "b"
  | "c"
  | "d"
  | "e"
  | "f"
  | "g"
  | "h"
  | "i"
  | "j"
  | "k"
  | "l"
  | "m"
  | "n"
  | "o"
  | "p"
  | "q"
  | "r"
  | "s"
  | "t"
  | "u"
  | "v"
  | "w"
  | "x"
  | "y"
  | "z"
  | "A"
  | "B"
  | "C"
  | "D"
  | "E"
  | "F"
  | "G"
  | "H"
  | "I"
  | "J"
  | "K"
  | "L"
  | "M"
  | "N"
  | "O"
  | "P"
  | "Q"
  | "R"
  | "S"
  | "T"
  | "U"
  | "V"
  | "W"
  | "X"
  | "Y"
  | "Z"
  | "0"
  | "1"
  | "2"
  | "3"
  | "4"
  | "5"
  | "6"
  | "7"
  | "8"
  | "9"
  | "_"

type _TakeIdent<S extends string, Acc extends string = ""> = S extends `${infer C}${infer Rest}`
  ? C extends _ParamChar
    ? _TakeIdent<Rest, `${Acc}${C}`>
    : [Acc, S]
  : [Acc, ""]

type _SegParams<Seg extends string> = Seg extends `${string}:${infer After}`
  ? _TakeIdent<After> extends [infer Name extends string, infer Rest extends string]
    ? Name extends ""
      ? _SegParams<Rest>
      : Name | _SegParams<Rest>
    : never
  : never

type _Walk<P extends string> = P extends `/${infer Rest}`
  ? _Walk<Rest>
  : P extends `${infer Head}/${infer Tail}`
    ? (Head extends `*${string}` ? "*" : _SegParams<Head>) | _Walk<Tail>
    : P extends `*${string}`
      ? "*"
      : _SegParams<P>

/** Extract named `:param` and `*` wildcard keys from a route path literal. */
export type PathParams<P extends string> = [_Walk<P>] extends [never]
  ? Record<string, never>
  : { [K in _Walk<P>]: string }

export type InferSchema<S, Fallback> = S extends StandardSchemaV1<unknown, infer O> ? O : Fallback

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
  Ctx extends AppContext,
> = (
  ctx: HandlerCtx<
    Opts extends { readonly params: infer P } ? InferSchema<P, PathParams<Path>> : PathParams<Path>,
    Opts extends { readonly query: infer Q } ? InferSchema<Q, unknown> : unknown,
    Opts extends { readonly body: infer B } ? InferSchema<B, unknown> : unknown,
    Opts extends { readonly headers: infer H } ? InferSchema<H, unknown> : unknown,
    Ctx
  >,
) => Promise<HandlerReturn> | HandlerReturn

export type UseArg =
  | Hyper<any>
  | HyperBuilderLike
  | GroupBuilder
  | RouteGroup
  | Route
  | readonly Route[]
  | HyperPlugin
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

const BODY_CAPS = { body: BODY_RUNTIME } as const
const WS_CAPS = { ws: WS_RUNTIME } as const

export class Hyper<Ctx extends AppContext = AppContext> implements HyperBuilderLike {
  readonly __hyperBuilder__ = true as const
  readonly #prefix: string
  readonly #options: HyperOptions
  readonly #routes: Route[] = []
  readonly #plugins: HyperPlugin[] = []
  readonly #middleware: Middleware[] = []
  #securityOverrides: Partial<SecurityDefaults>
  #built: HyperApp | undefined
  #server: Server<unknown> | undefined

  constructor(opts: HyperOptions = {}) {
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

  get routes(): BunRoutes {
    return this.build().routes
  }

  get websocket(): WebSocketHandler<WsSocketData> | undefined {
    return this.build().websocket
  }

  readonly fetch: (req: Request, server?: unknown) => Response | Promise<Response> = (
    req,
    server,
  ) => this.build().fetch(req, server)

  get port(): number {
    return this.#options.port ?? Number(process.env.PORT ?? 3000)
  }

  get hostname(): string {
    return (
      this.#options.hostname ?? (process.env.NODE_ENV === "production" ? "0.0.0.0" : "localhost")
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

  get development(): boolean | undefined {
    return this.#options.development
  }

  get<Path extends string>(path: Path, handler: VerbHandler<Path, undefined, Ctx>): this
  get<Path extends string, const O extends RouteOpts>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, Ctx>,
  ): this
  get(path: string, body: string): this
  get(path: string, a: unknown, b?: unknown): this {
    return this.#addRoute("GET", path, a, b)
  }

  post<Path extends string>(path: Path, handler: VerbHandler<Path, undefined, Ctx>): this
  post<Path extends string, const O extends RouteOpts>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, Ctx>,
  ): this
  post(path: string, body: string): this
  post(path: string, a: unknown, b?: unknown): this {
    return this.#addRoute("POST", path, a, b)
  }

  put<Path extends string>(path: Path, handler: VerbHandler<Path, undefined, Ctx>): this
  put<Path extends string, const O extends RouteOpts>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, Ctx>,
  ): this
  put(path: string, body: string): this
  put(path: string, a: unknown, b?: unknown): this {
    return this.#addRoute("PUT", path, a, b)
  }

  patch<Path extends string>(path: Path, handler: VerbHandler<Path, undefined, Ctx>): this
  patch<Path extends string, const O extends RouteOpts>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, Ctx>,
  ): this
  patch(path: string, body: string): this
  patch(path: string, a: unknown, b?: unknown): this {
    return this.#addRoute("PATCH", path, a, b)
  }

  delete<Path extends string>(path: Path, handler: VerbHandler<Path, undefined, Ctx>): this
  delete<Path extends string, const O extends RouteOpts>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, Ctx>,
  ): this
  delete(path: string, body: string): this
  delete(path: string, a: unknown, b?: unknown): this {
    return this.#addRoute("DELETE", path, a, b)
  }

  head<Path extends string>(path: Path, handler: VerbHandler<Path, undefined, Ctx>): this
  head<Path extends string, const O extends RouteOpts>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, Ctx>,
  ): this
  head(path: string, body: string): this
  head(path: string, a: unknown, b?: unknown): this {
    return this.#addRoute("HEAD", path, a, b)
  }

  options<Path extends string>(path: Path, handler: VerbHandler<Path, undefined, Ctx>): this
  options<Path extends string, const O extends RouteOpts>(
    path: Path,
    opts: O,
    handler: VerbHandler<Path, O, Ctx>,
  ): this
  options(path: string, body: string): this
  options(path: string, a: unknown, b?: unknown): this {
    return this.#addRoute("OPTIONS", path, a, b)
  }

  /** Register a WebSocket route with middleware, schema validation, and default CSWSH Origin checks. */
  ws<
    Path extends string,
    P extends StandardSchemaV1 | undefined = undefined,
    Q extends StandardSchemaV1 | undefined = undefined,
    H extends StandardSchemaV1 | undefined = undefined,
    M extends StandardSchemaV1 | undefined = undefined,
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
      Ctx
    >,
  ): this {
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
        ...(opts.open && { open: opts.open }),
        ...(opts.onMessage && { onMessage: opts.onMessage }),
        ...(opts.drain && { drain: opts.drain }),
        ...(opts.close && { close: opts.close }),
        ...(opts.error && { error: opts.error }),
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
    return this
  }

  router(cfg: PlainRouterConfig): this {
    this.#invalidate()
    return this.#useGroup(fromPlainRouter(cfg, "").toRouteGroup())
  }

  use(mw: Middleware): this
  use<Out extends HyperBuilderLike>(ext: (app: Hyper<Ctx>) => Out): Out
  use(prefix: string, sub: Hyper<any> | HyperBuilderLike): this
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
    if (arg instanceof GroupBuilder) return this.#useGroup(arg.toRouteGroup())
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
  decorate<A extends object>(factory: (env?: unknown) => A | Promise<A>): Hyper<Ctx & Readonly<A>> {
    this.#invalidate()
    this.#plugins.push(decorate(factory))
    return this as unknown as Hyper<Ctx & Readonly<A>>
  }

  /** Attach per-request context derivation run before route handlers (widens `Ctx`). */
  derive<A extends object>(
    factory: (args: {
      readonly ctx: Ctx
      readonly env?: unknown
      readonly req: Request
    }) => A | Promise<A>,
  ): Hyper<Ctx & Readonly<A>> {
    this.#invalidate()
    this.#plugins.push(derive(factory))
    return this as unknown as Hyper<Ctx & Readonly<A>>
  }

  /** Declare env schema parsed at boot; replaces any prior `.env()` configuration. */
  env(cfg: EnvConfigLike): this {
    this.#invalidate()
    const idx = this.#plugins.findIndex((p) => p.name === ENV_PLUGIN_NAME)
    const plugin = defineEnv(cfg)
    if (idx >= 0) this.#plugins[idx] = plugin
    else this.#plugins.unshift(plugin)
    return this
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
      plugins: this.#plugins,
      ...(this.#options.formatError && { formatError: this.#options.formatError }),
      ...(this.#options.websocket && { websocket: this.#options.websocket }),
      security: this.#securityOverrides,
    }
    this.#built = app(config)
    return this.#built
  }

  // Kept off the prototype so Bun's default-export server auto-serves `export default new Hyper()...`
  // instead of mistaking the instance for an already-running `Bun.Server`.
  declare stop?: (drain?: boolean) => Promise<void>

  listen(portOrOpts?: number | ListenOptions): this & { stop(drain?: boolean): Promise<void> } {
    const built = this.build()
    if (process.env.HYPER_SKIP_LISTEN) {
      return this as this & { stop(drain?: boolean): Promise<void> }
    }
    const opts: ListenOptions =
      typeof portOrOpts === "number" ? { port: portOrOpts } : (portOrOpts ?? {})
    this.#server = startServer(
      this,
      built,
      {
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
      },
      opts,
    )
    this.stop = (drain = true) => this.close(drain)
    return this as this & { stop(drain?: boolean): Promise<void> }
  }

  async close(drain = true, drainLimitMs?: number): Promise<void> {
    const s = this.#server
    delete this.stop
    this.#server = undefined
    await stopServer(this, s, drain, drainLimitMs)
    await this.#built?.dispose()
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  #invalidate(): void {
    this.#built = undefined
  }

  #addRoute(
    method: HttpMethod,
    path: string,
    optsOrHandler: unknown,
    maybeHandler?: unknown,
  ): this {
    this.#invalidate()
    const fullPath = joinPaths(this.#prefix, path)

    if (typeof optsOrHandler === "string" && maybeHandler === undefined) {
      const r = this.#verbBuilder(method, fullPath).staticResponse(
        new Response(optsOrHandler, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      )
      this.#routes.push(applyMiddleware(r, this.#middleware.slice(), fullPath))
      return this
    }

    const opts = maybeHandler !== undefined ? (optsOrHandler as RouteOpts) : undefined
    const handler = (maybeHandler ?? optsOrHandler) as (
      ctx: HandlerCtx,
    ) => HandlerReturn | Promise<HandlerReturn>

    let builder: RouteBuilder = this.#verbBuilder(method, fullPath)
    if (opts) {
      if (opts.params) builder = builder.params(opts.params)
      if (opts.query) builder = builder.query(opts.query)
      if (opts.body) builder = builder.body(opts.body)
      if (opts.headers) builder = builder.headers(opts.headers)
      if (opts.meta) builder = builder.meta(opts.meta)
      if (opts.responses) builder = builder.responses(opts.responses)
      if (opts.bodyLimitBytes !== undefined) builder = builder.bodyLimit(opts.bodyLimitBytes)
      if (opts.rawBody) builder = builder.rawBody()
      if (opts.throws) builder = builder.throws(opts.throws)
      if (opts.errors) builder = builder.errors(opts.errors)
      if (opts.use) for (const mw of opts.use) builder = builder.use(mw)
    }

    // Instance middleware wraps route middleware so app-wide guards run before route-level middleware.
    this.#routes.push(applyMiddleware(builder.handle(handler), this.#middleware.slice(), fullPath))
    return this
  }

  #verbBuilder(method: HttpMethod, path: string): RouteBuilder {
    return new RouteBuilder(method, path, undefined, hasBody(method) ? BODY_CAPS : undefined)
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

export function hyper(opts?: HyperOptions): Hyper {
  return new Hyper(opts)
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

function isPluginExtension(x: unknown): x is HyperPluginExtension<Hyper<AppContext>, unknown> {
  return (
    typeof x === "function" &&
    HYPER_PLUGIN_EXTEND in x &&
    (x as unknown as Record<PropertyKey, unknown>)[HYPER_PLUGIN_EXTEND] === true
  )
}
