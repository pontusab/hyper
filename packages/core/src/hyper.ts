/**
 * Hyper — the top-level chain API.
 *
 * A thin, ergonomic wrapper around `app({...})` + the `route.<verb>`
 * builder. Construct a server with `new Hyper()`, add routes via verb
 * shortcuts, compose sub-apps / plugins / middleware / namespaces via
 * the polymorphic `.use()`, and boot with `.listen()`.
 *
 *   export default new Hyper()
 *     .get("/", () => "Hello Hyper")
 *
 * `Hyper` exposes an own `fetch` function property along with `routes`,
 * `port`, `hostname`, `idleTimeout`, and `maxRequestBodySize`, so Bun
 * natively auto-serves the default export (`bun src/app.ts` / `bun --hot`)
 * without calling `.listen()`. `.listen()` remains available for explicit
 * programmatic startup.
 *
 * The chain class is additive — everything still lowers to the existing
 * `Route`/`HyperApp` primitives, so plugins, openapi projection,
 * testing, and CLI tooling keep working unchanged.
 */

import type { Server, WebSocketHandler } from "bun"
import { largestBodyLimit } from "./adapters/bun.ts"
import { app } from "./app.ts"
import { HyperError } from "./error.ts"
import { GroupBuilder, fromPlainRouter } from "./group.ts"
import { type Middleware, applyMiddleware } from "./middleware.ts"
import { PREBAKED_TEXT_HEADERS } from "./response.ts"
import { RouteBuilder } from "./route.ts"
import type { HandlerCtx } from "./route.ts"
import { DEFAULT_SECURITY } from "./security.ts"
import type { StandardSchemaV1 } from "./standard-schema.ts"
import { mountSubApp } from "./sub-app.ts"
import {
  WS_ROUTE_META_KEY,
  type WsRouteOpts,
  type WsServerOptions,
  type WsSocketData,
  checkWsOrigin,
  createBunWebSocketHandler,
  getUpgradeServer,
  negotiateSubprotocol,
} from "./ws.ts"
import type {
  AppConfig,
  AppContext,
  BunRoutes,
  DecorateFactory,
  DeriveFactory,
  EnvConfigLike,
  HandlerReturn,
  HttpMethod,
  HyperApp,
  HyperPlugin,
  InvokeInput,
  InvokeResult,
  PlainRouterConfig,
  Route,
  RouteGroup,
  RouteMeta,
  SecurityDefaults,
  TestOverrides,
} from "./types.ts"

/** Single source of truth for `@hyper/core` version (re-exported from `index.ts`). */
export const VERSION: string = "1.4.1"

/** Constructor-time options. */
export interface HyperOptions {
  /** Mount all routes added on this instance under this prefix. */
  readonly prefix?: string
  /** Security baseline overrides — merged with secure-by-default. */
  readonly security?: Partial<SecurityDefaults>
  /** Env schema + secrets + source. Parsed at boot. */
  readonly env?: EnvConfigLike
  /** Optional name — surfaces in banner, logs, and error messages. */
  readonly name?: string
  /** Port for Bun default-export serving & `.listen()`. Default: Number(process.env.PORT ?? 3000). */
  readonly port?: number
  /** Bind hostname. Default: "0.0.0.0" in production, "localhost" in dev. */
  readonly hostname?: string
  /** Bun.serve idleTimeout (seconds). Default: 10. */
  readonly idleTimeout?: number
  /** Bun.serve development flag. */
  readonly development?: boolean
  /** Enable HTTP/2 in Bun.serve (typically paired with `tls`). */
  readonly http2?: boolean
  /**
   * Also listen for HTTP/3 on the same port (experimental in Bun 1.5). Needs `tls`.
   */
  readonly http3?: boolean
  /** TLS certificate/key options for HTTPS & HTTP/2. */
  readonly tls?: import("bun").TLSOptions
  /** Enable SO_REUSEPORT for multi-process scaling. */
  readonly reusePort?: boolean
  /** Native Bun.serve maxRequestBodySize in bytes. Defaults to security.bodyLimitBytes. */
  readonly maxRequestBodySize?: number
  /**
   * Custom wire formatter for every error response (thrown `HyperError`, validation,
   * 404, 405, body limits, and 500s). Pass `problemJson()` for RFC 9457 `application/problem+json`.
   */
  readonly formatError?: import("./problem.ts").ErrorFormatter
  /** Server-level WebSocket resource limits (when `.ws()` routes are registered). */
  readonly websocket?: WsServerOptions
}

/** Options for `.listen()`. */
export interface ListenOptions {
  readonly port?: number
  readonly hostname?: string
  /** Bun.serve idleTimeout (seconds). Default: 10. */
  readonly idleTimeout?: number
  /** Bun.serve development flag. In Bun 1.5+, omitted defers to Bun's production default (or --hot/--watch). */
  readonly development?: boolean
  /** Enable HTTP/2 in Bun.serve (Bun 1.4.1+/1.5). Typically paired with `tls`. */
  readonly http2?: boolean
  /**
   * Also listen for HTTP/3 on the same port (experimental in Bun 1.5). Needs `tls`.
   */
  readonly http3?: boolean
  /** TLS certificate/key options for HTTPS & HTTP/2. */
  readonly tls?: import("bun").TLSOptions
  /** Enable SO_REUSEPORT for multi-process scaling (explicit in Bun 1.5+). */
  readonly reusePort?: boolean
  /** Native Bun.serve maxRequestBodySize in bytes. Defaults to security.bodyLimitBytes. */
  readonly maxRequestBodySize?: number
  /** Server-level WebSocket resource limits (overrides `new Hyper({ websocket })`). */
  readonly websocket?: WsServerOptions
  /** Print the startup banner. Default: true outside of production. */
  readonly banner?: boolean
  /** Wire SIGTERM/SIGINT → drain. Default: true. */
  readonly drain?: boolean
  /**
   * How long a signal waits for open requests before closing them, in ms. Event streams never
   * finish by themselves. Default: 9000, because Docker kills a container after 10 seconds.
   */
  readonly drainTimeoutMs?: number
}

// Type helpers

/**
 * Extract the `:param` tokens from a path literal as a `{ [name]: string }`
 * record. Mirrors the runtime grammar exactly:
 *
 *   - Param names match `[A-Za-z_][A-Za-z0-9_]*`.
 *   - Anything else (including `.`, `@`, `-`, slashes) is a literal that ends
 *     the param name. So `"/r/:name@:version.json"` infers `{ name; version }`,
 *     not `{ "name@:version.json"; ... }`.
 *
 * Falls back to an empty record when the path has no params — destructuring
 * `({ params })` stays valid on schema-less static paths.
 */
type _IdentChar =
  | "_"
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

/** Walk forward from a `:`, accumulating identifier chars into the name. */
type _ReadName<P extends string, Acc extends string = ""> = P extends `${infer C}${infer Rest}`
  ? C extends _IdentChar
    ? _ReadName<Rest, `${Acc}${C}`>
    : { name: Acc; rest: P }
  : { name: Acc; rest: "" }

/**
 * Walk the path character-by-character, accumulating each `:name` we hit
 * into a union. We can't use `${string}:${infer After}` because TS
 * template-literal inference is greedy on the prefix and would skip over
 * intermediate params (e.g. dropping `name` from `:name@:version`).
 */
type _Walk<P extends string, Acc extends string = never> = P extends `:${infer After}`
  ? _ReadName<After> extends { name: infer N; rest: infer R }
    ? N extends ""
      ? // ":" not followed by an identifier char — treat as literal, advance one char.
        After extends `${string}${infer Tail}`
        ? _Walk<Tail, Acc>
        : Acc
      : N extends string
        ? R extends string
          ? _Walk<R, Acc | N>
          : Acc | N
        : Acc
    : Acc
  : P extends `${infer _C}${infer Rest}`
    ? _Walk<Rest, Acc>
    : Acc

export type PathParams<P extends string> = [_Walk<P>] extends [never]
  ? Record<string, never>
  : { [K in _Walk<P>]: string }

/**
 * Narrow the output of a `StandardSchemaV1` or fall back to `Fallback`
 * when the schema is absent (undefined in the options bag).
 */
export type InferSchema<S, Fallback> = S extends StandardSchemaV1<unknown, infer O> ? O : Fallback

/** Per-route options accepted by the verb shortcuts. */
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
  /** What the route returns, keyed by HTTP status. For OpenAPI and the generated client. */
  readonly responses?: Record<number, StandardSchemaV1>
  /** Largest body this route accepts. Overrides `security.bodyLimitBytes`. */
  readonly bodyLimitBytes?: number
  /** Leave the body unread, so the handler can stream `req.body`. */
  readonly rawBody?: boolean
  /** Declared thrown-error shapes keyed by HTTP status. */
  readonly throws?: Record<number, StandardSchemaV1>
  /** Named error-code catalog. */
  readonly errors?: Record<string, StandardSchemaV1>
}

/** The typed handler signature for `new Hyper<Ctx>().<verb>(path, [opts,] handler)`. */
export type VerbHandler<
  Path extends string = string,
  Opts extends RouteOpts | undefined = undefined,
  Ctx extends AppContext = AppContext,
> = (
  ctx: HandlerCtx<
    Opts extends { params: infer P } ? InferSchema<P, PathParams<Path>> : PathParams<Path>,
    Opts extends { query: infer Q } ? InferSchema<Q, unknown> : unknown,
    Opts extends { body: infer B } ? InferSchema<B, unknown> : unknown,
    Opts extends { headers: infer H } ? InferSchema<H, unknown> : unknown,
    Ctx
  >,
) => HandlerReturn | Promise<HandlerReturn>

/**
 * Polymorphic dispatch — `.use()` accepts any of these shapes.
 *
 * Order of discrimination (see {@link Hyper.use}):
 *   1. `Hyper`  — sub-app composition (its own prefix honored).
 *   2. `GroupBuilder` — flatten to RouteGroup, apply parent prefix.
 *   3. `RouteGroup`   — same as above.
 *   4. `Route` | `Route[]` — register directly.
 *   5. `HyperPlugin`  — install (must have `name: string`).
 *   6. `Middleware`   — `typeof fn === "function"`, appended to the stack.
 *   7. Plain object   — walked as an ESM namespace / PlainRouter.
 */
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

/** Brand used for duck-typed recognition across package boundaries. */
export const HYPER_BUILDER_BRAND = "__hyperBuilder__" as const

/**
 * Symbol protocol for opt-in plugins that enrich the `Hyper` fluent builder
 * (e.g. `@hyper/effect` returning an Effect-typed builder from `.use(effectPlugin(...))`).
 * Zero runtime cost on the request hot path — checked only once at `.use()` time.
 */
export const HYPER_PLUGIN_EXTEND: unique symbol = Symbol.for(
  "hyper.plugin.extend",
) as unknown as typeof HYPER_PLUGIN_EXTEND

/** Structural shape for builder wrappers (such as `EffectHyper`) mountable via `.use()`. */
export interface HyperBuilderLike {
  readonly __hyperBuilder__: true
  build(): HyperApp
}

/** Plugin extension protocol consumed by `Hyper.use(...)`. */
export interface HyperPluginExtension<In, Out> {
  (app: In): Out
  readonly [HYPER_PLUGIN_EXTEND]: true
}

// One process-level signal listener shared across all listening Hyper instances.
/** Listening instances, with how long each waits for open requests on a signal, in ms. */
const activeServers: Map<Hyper<any>, number> = new Map()
let drainInstalled = false
let shuttingDown = false

function installDrainHandlersOnce(): void {
  if (drainInstalled) return
  drainInstalled = true
  const shutdown = (signal: string): void => {
    const exit = (): never => process.exit(signal === "SIGTERM" ? 128 + 15 : 128 + 2)
    if (shuttingDown) exit()
    shuttingDown = true
    // `close()` also disposes what `.decorate()` and plugins opened.
    const pending = [...activeServers].map(([inst, drainLimitMs]) =>
      inst.close(true, drainLimitMs).catch((e: unknown) => {
        console.error("hyper: shutdown failed:", e)
      }),
    )
    void Promise.all(pending).then(exit)
  }
  process.on("SIGTERM", () => shutdown("SIGTERM"))
  process.on("SIGINT", () => shutdown("SIGINT"))
}

/**
 * The top-level chain class.
 *
 * Mutable by design — every method returns `this`. Once `.build()` or
 * `.listen()` has produced a `HyperApp`, subsequent mutations transparently
 * invalidate the cache and rebuild on next access.
 */
export class Hyper<Ctx extends AppContext = AppContext> {
  /** Duck-typed brand so CLI tooling can recognize a `Hyper` across package boundaries. */
  readonly __hyperBuilder__ = true

  readonly #prefix: string
  readonly #options: HyperOptions
  readonly #routes: Route[] = []
  readonly #middleware: Middleware[] = []
  readonly #decorators: DecorateFactory[] = []
  readonly #derives: DeriveFactory[] = []
  readonly #plugins: HyperPlugin[] = []
  #envConfig?: EnvConfigLike
  #securityOverrides: Partial<SecurityDefaults> = {}
  #built: HyperApp | undefined
  #server: Server<unknown> | undefined

  constructor(opts: HyperOptions = {}) {
    this.#prefix = normalizePrefix(opts.prefix ?? "")
    this.#options = opts
    if (opts.security) this.#securityOverrides = { ...opts.security }
    if (opts.env !== undefined) this.#envConfig = opts.env
  }

  // Introspection

  /** The normalized prefix (e.g. "/users"). Empty string when unset. */
  get prefix(): string {
    return this.#prefix
  }

  /** The live `Bun.Server` — populated after `.listen()`. */
  get server(): Server<unknown> | undefined {
    return this.#server
  }

  /** Display name (for banners / diagnostics). */
  get name(): string {
    return this.#options.name ?? "hyper"
  }

  /** Raw route list — forwards to the built app. */
  get routeList(): readonly Route[] {
    return this.build().routeList
  }

  /** `Bun.serve({ routes })` compatible map — forwards to the built app. */
  get routes(): BunRoutes {
    return this.build().routes
  }

  /** `Bun.serve({ websocket })` handler — populated when `.ws()` routes are registered. */
  get websocket(): WebSocketHandler<WsSocketData> | undefined {
    return this.build().websocket
  }

  /**
   * Own function property (not a prototype getter) so `export default new Hyper()`
   * is natively auto-served by Bun (`bun src/app.ts`, `bun --hot src/app.ts`)
   * without calling `.listen()`.
   */
  readonly fetch: (req: Request, server?: unknown) => Response | Promise<Response> = (
    req,
    server,
  ) => (this.#built ?? this.build()).fetch(req, server)

  /** Listening port for Bun default-export serving & `.listen()`. */
  get port(): number {
    return this.#options.port ?? Number(process.env.PORT ?? 3000)
  }

  /** Bind hostname for Bun default-export serving & `.listen()`. */
  get hostname(): string {
    return (
      this.#options.hostname ?? (process.env.NODE_ENV === "production" ? "0.0.0.0" : "localhost")
    )
  }

  /** Bun.serve idleTimeout (seconds). */
  get idleTimeout(): number {
    return this.#options.idleTimeout ?? 10
  }

  /** Bun.serve maxRequestBodySize (bytes). */
  get maxRequestBodySize(): number {
    return this.#options.maxRequestBodySize ?? largestBodyLimit(this.build())
  }

  /** Bun.serve SO_REUSEPORT option. */
  get reusePort(): boolean | undefined {
    return this.#options.reusePort
  }

  /** Bun.serve HTTP/2 option. */
  get http2(): boolean | undefined {
    return this.#options.http2
  }

  /** Bun.serve HTTP/3 option. */
  get http3(): boolean | undefined {
    return this.#options.http3
  }

  /** Bun.serve TLS options. */
  get tls(): import("bun").TLSOptions | undefined {
    return this.#options.tls
  }

  /** Bun.serve development flag. */
  get development(): boolean | undefined {
    return this.#options.development
  }

  // Verb shortcuts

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

  /**
   * Register a WebSocket route. Runs Hyper middleware, `.derive()`, schema validation,
   * and default CSWSH `Origin` checks BEFORE upgrading the connection via `Bun.serve`.
   */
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
    let builder: RouteBuilder = this.#verbBuilder("GET", fullPath)

    if (opts.params) builder = builder.params(opts.params) as unknown as RouteBuilder
    if (opts.query) builder = builder.query(opts.query) as unknown as RouteBuilder
    if (opts.headers) builder = builder.headers(opts.headers) as unknown as RouteBuilder
    if (opts.use) for (const mw of opts.use) builder = builder.use(mw)

    const mergedMeta: RouteMeta & Record<string, unknown> = {
      internal: true,
      ...opts.meta,
      [WS_ROUTE_META_KEY]: true,
    }
    builder = builder.meta(mergedMeta)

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

    this.#routes.push(
      applyMiddleware(builder.handle(handler) as Route, this.#middleware.slice(), fullPath),
    )
    return this
  }

  // Composition

  /** Register a plain-object router. Nested keys become a group tree. */
  router(cfg: PlainRouterConfig): this {
    this.#invalidate()
    const g = fromPlainRouter(cfg as never, "")
    for (const r of g.build().routes) {
      this.#routes.push(this.#prefixAndWrap(r, ""))
    }
    return this
  }

  /** Polymorphic `.use()` — see {@link UseArg}. */
  use(mw: Middleware): this
  use<Out extends HyperBuilderLike>(ext: (app: Hyper<Ctx>) => Out): Out
  use(prefix: string, sub: Hyper<any> | HyperBuilderLike): this
  use(arg: UseArg): this
  use(arg1: unknown, arg2?: unknown): unknown {
    if (arg2 === undefined && isPluginExtension(arg1)) {
      return arg1(this)
    }

    this.#invalidate()

    if (typeof arg1 === "string") {
      if (!(arg2 instanceof Hyper) && !isHyperBuilderLike(arg2)) {
        throw new Error("Hyper.use(prefix, sub): the second argument must be a Hyper instance.")
      }
      return this.#useSubApp(arg2, normalizePrefix(arg1))
    }

    const arg = arg1
    if (arg instanceof Hyper || isHyperBuilderLike(arg)) return this.#useSubApp(arg, "")
    if (arg instanceof GroupBuilder) return this.#useGroup(arg.build())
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
    // Walk ESM namespaces / plain objects for Route-shaped values.
    if (typeof arg === "object" && arg !== null) {
      return this.#useNamespace(arg as Record<string, unknown>)
    }

    throw new Error(
      "Hyper.use: unsupported argument. Accepts Hyper sub-app, GroupBuilder, RouteGroup, Route(s), HyperPlugin, Middleware, or ESM namespace.",
    )
  }

  /** Mount a single plugin by name. Identical to `.use(plugin)`. */
  plugin(p: HyperPlugin): this {
    this.#invalidate()
    this.#plugins.push(p)
    return this
  }

  /**
   * Static context decoration (db, redis, caches) — constructed once at boot.
   * Returns a `Hyper` with the widened `Ctx` so downstream handlers see the
   * added shape without casting.
   */
  decorate<A extends object>(factory: (env?: unknown) => A | Promise<A>): Hyper<Ctx & Readonly<A>> {
    this.#invalidate()
    this.#decorators.push(factory as DecorateFactory)
    return this as unknown as Hyper<Ctx & Readonly<A>>
  }

  /**
   * Per-request context derivation. Runs once per request, after decorators
   * and before the handler. Returned fields merge into `ctx` and are visible
   * to the handler with full type inference.
   */
  derive<A extends object>(
    factory: (args: { ctx: Ctx; env?: unknown; req: Request }) => A | Promise<A>,
  ): Hyper<Ctx & Readonly<A>> {
    this.#invalidate()
    this.#derives.push(factory as unknown as DeriveFactory)
    return this as unknown as Hyper<Ctx & Readonly<A>>
  }

  /** Declare env schema. Parsed at boot; `parseEnv` throws on bad input. */
  env(cfg: EnvConfigLike): this {
    this.#invalidate()
    this.#envConfig = cfg
    return this
  }

  /** Partial overrides over the secure-by-default baseline. */
  security(overrides: Partial<SecurityDefaults>): this {
    this.#invalidate()
    this.#securityOverrides = { ...this.#securityOverrides, ...overrides }
    return this
  }

  // Build & listen

  /**
   * Construct (and memoize) the underlying `HyperApp`. Safe to call
   * many times; re-runs only when chain state has been mutated since
   * the last call.
   */
  build(): HyperApp {
    if (this.#built) return this.#built
    const config: AppConfig = {
      routes: this.#routes,
      plugins: this.#plugins,
      decorate: this.#decorators,
      derive: this.#derives,
      ...(this.#envConfig && { env: this.#envConfig }),
      ...(this.#options.formatError && { formatError: this.#options.formatError }),
      ...(this.#options.websocket && { websocket: this.#options.websocket }),
      security: this.#securityOverrides,
    }
    this.#built = app(config)
    return this.#built
  }

  /**
   * Populated only while a live server is bound via `.listen()`. Kept off
   * the prototype so Bun's native default-export server auto-serves
   * `export default new Hyper()...` instead of mistaking it for an already-
   * running `Bun.Server`, while preventing double-binding when `.listen()`
   * was explicitly called.
   */
  declare stop?: (drain?: boolean) => Promise<void>

  /**
   * Boot a real `Bun.serve` unless `process.env.HYPER_SKIP_LISTEN` is
   * set. Returns `this` (with `.stop()` attached) so the chain can still
   * be exported cleanly:
   *
   *   export default new Hyper().get("/", () => "hi")
   */
  listen(portOrOpts?: number | ListenOptions): this & { stop(drain?: boolean): Promise<void> } {
    const built = this.build()

    if (process.env.HYPER_SKIP_LISTEN) {
      return this as this & { stop(drain?: boolean): Promise<void> }
    }

    const opts: ListenOptions =
      typeof portOrOpts === "number" ? { port: portOrOpts } : (portOrOpts ?? {})
    const isProd = process.env.NODE_ENV === "production"
    const port = opts.port ?? this.#options.port ?? Number(process.env.PORT ?? 3000)
    const hostname = opts.hostname ?? this.#options.hostname ?? (isProd ? "0.0.0.0" : "localhost")
    const idleTimeout = opts.idleTimeout ?? this.#options.idleTimeout ?? 10
    const maxRequestBodySize =
      opts.maxRequestBodySize ?? this.#options.maxRequestBodySize ?? largestBodyLimit(built)
    const development = opts.development ?? this.#options.development
    const http2 = opts.http2 ?? this.#options.http2
    const http3 = opts.http3 ?? this.#options.http3
    const tls = opts.tls ?? this.#options.tls
    const reusePort = opts.reusePort ?? this.#options.reusePort
    const bannerOn = opts.banner ?? !isProd
    const drainOn = opts.drain !== false

    const wsHandler = built.websocket
      ? opts.websocket
        ? createBunWebSocketHandler(
            { ...this.#options.websocket, ...opts.websocket },
            this.#securityOverrides.bodyLimitBytes ?? DEFAULT_SECURITY.bodyLimitBytes,
          )
        : built.websocket
      : undefined

    this.#server = Bun.serve({
      port,
      hostname,
      routes: built.routes as unknown as Record<string, Response>,
      fetch: built.fetch,
      idleTimeout,
      maxRequestBodySize,
      ...(wsHandler !== undefined ? { websocket: wsHandler } : {}),
      ...(development !== undefined ? { development } : {}),
      ...(http2 !== undefined ? { http2 } : {}),
      ...(http3 !== undefined ? { http3 } : {}),
      ...(tls !== undefined ? { tls } : {}),
      ...(reusePort !== undefined ? { reusePort } : {}),
    } as Parameters<typeof Bun.serve>[0])

    this.stop = (drain = true) => this.close(drain)

    if (bannerOn) {
      const n = built.routeList.length
      const plural = n === 1 ? "route" : "routes"
      const scheme = tls ? "https" : "http"
      const proto = `${http2 ? " [h2]" : ""}${http3 ? " [h3]" : ""}`
      console.log(
        `${this.name} ${VERSION} listening on ${scheme}://${this.#server.hostname}:${this.#server.port}${proto} (${n} ${plural})`,
      )
    }

    if (drainOn) {
      activeServers.set(this, opts.drainTimeoutMs ?? 9_000)
      installDrainHandlersOnce()
    }

    return this as this & { stop(drain?: boolean): Promise<void> }
  }

  /**
   * Stop the live server and dispose static context / plugin resources.
   * `drain` (default true) waits for in-flight requests; pass `false` to
   * immediately force-close. After `drainLimitMs`, requests still open are closed too.
   */
  async close(drain = true, drainLimitMs?: number): Promise<void> {
    const s = this.#server
    delete this.stop
    if (s) {
      activeServers.delete(this)
      this.#server = undefined
      const stopped = s.stop(!drain)
      if (drain && drainLimitMs !== undefined) {
        let limit: ReturnType<typeof setTimeout> | undefined
        const expired = new Promise<void>((resolve) => {
          limit = setTimeout(() => resolve(s.stop(true)), drainLimitMs)
        })
        try {
          await Promise.race([stopped, expired])
        } finally {
          clearTimeout(limit) // Or it would keep the process alive.
        }
      } else {
        await stopped
      }
    }
    await this.#built?.dispose?.()
  }

  // HyperApp proxies

  invoke(input: InvokeInput): Promise<InvokeResult> {
    return this.build().invoke(input)
  }
  toOpenAPI(cfg?: Parameters<HyperApp["toOpenAPI"]>[0]): ReturnType<HyperApp["toOpenAPI"]> {
    return this.build().toOpenAPI(cfg)
  }
  toMCPManifest(
    cfg?: Parameters<HyperApp["toMCPManifest"]>[0],
  ): ReturnType<HyperApp["toMCPManifest"]> {
    return this.build().toMCPManifest(cfg)
  }
  toClientManifest(
    cfg?: Parameters<HyperApp["toClientManifest"]>[0],
  ): ReturnType<HyperApp["toClientManifest"]> {
    return this.build().toClientManifest(cfg)
  }
  test(overrides?: TestOverrides): HyperApp {
    return this.build().test(overrides)
  }

  // Internal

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

    // Static string shortcut: a prebaked Response on Bun's native path, unless middleware applies.
    if (typeof optsOrHandler === "string" && maybeHandler === undefined) {
      const fullPath = joinPaths(this.#prefix, path)
      const r = this.#verbBuilder(method, fullPath).staticResponse(
        new Response(optsOrHandler, { status: 200, headers: PREBAKED_TEXT_HEADERS }),
      ) as Route
      this.#routes.push(applyMiddleware(r, this.#middleware.slice(), fullPath))
      return this
    }

    let opts: RouteOpts | undefined
    let handler: (ctx: HandlerCtx) => HandlerReturn | Promise<HandlerReturn>
    if (maybeHandler !== undefined) {
      opts = optsOrHandler as RouteOpts
      handler = maybeHandler as (ctx: HandlerCtx) => HandlerReturn | Promise<HandlerReturn>
    } else {
      handler = optsOrHandler as (ctx: HandlerCtx) => HandlerReturn | Promise<HandlerReturn>
    }

    const fullPath = joinPaths(this.#prefix, path)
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

    // Instance middleware runs outside route middleware, so app-wide auth comes before
    // anything a route adds, such as a response cache.
    this.#routes.push(
      applyMiddleware(builder.handle(handler) as Route, this.#middleware.slice(), fullPath),
    )
    return this
  }

  #verbBuilder(method: HttpMethod, path: string): RouteBuilder {
    return new RouteBuilder(method, path)
  }

  #useSubApp(sub: Hyper<any> | HyperBuilderLike, extraPrefix: string): this {
    // Sub-app routes already carry the sub-app's own prefix, middleware, and transformRoute.
    const mounted = mountSubApp(
      sub.build(),
      joinPaths(this.#prefix, extraPrefix),
      this.#middleware.slice(),
      joinPaths,
    )
    if (mounted.disposePlugins.length > 0) this.#plugins.push(...mounted.disposePlugins)
    if (mounted.decorators.length > 0) this.#decorators.push(...mounted.decorators)
    this.#routes.push(...mounted.routes)
    return this
  }

  #useGroup(g: RouteGroup): this {
    // A RouteGroup has its prefix already baked into each route's path.
    for (const r of g.routes) {
      this.#routes.push(this.#prefixAndWrap(r, ""))
    }
    return this
  }

  #useRoutes(routes: readonly Route[]): this {
    for (const r of routes) {
      this.#routes.push(this.#prefixAndWrap(r, ""))
    }
    return this
  }

  #useNamespace(ns: Record<string, unknown>): this {
    for (const value of Object.values(ns)) {
      if (isRoute(value)) {
        this.#routes.push(this.#prefixAndWrap(value, ""))
      } else if (value && typeof value === "object" && !Array.isArray(value)) {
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

/**
 * `hyper(opts?)` — factory alias for `new Hyper(opts)`. Returns the
 * same class instance, so `instanceof Hyper` continues to work.
 */
export function hyper(opts?: HyperOptions): Hyper {
  return new Hyper(opts)
}

// Helpers

/**
 * Combine two path segments, matching Elysia's "prefix = /users, path
 * = /" → "/users" intuition. Whichever segment is empty is dropped; a
 * path of "/" at the tail collapses to the prefix.
 */
export function joinPaths(prefix: string, rest: string): string {
  const p = prefix === "" || prefix === "/" ? "" : prefix
  const r = rest === "" || rest === "/" ? "" : rest.startsWith("/") ? rest : `/${rest}`
  if (p === "" && r === "") return "/"
  if (p === "") return r
  if (r === "") return p
  return `${p}${r}`
}

function normalizePrefix(p: string): string {
  if (p === "" || p === "/") return ""
  let out = p.startsWith("/") ? p : `/${p}`
  if (out.endsWith("/")) out = out.slice(0, -1)
  return out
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
  if (typeof x !== "object" || x === null) return false
  if (typeof (x as HyperPlugin).name !== "string") return false
  // Exclude routes, which also carry `.handler`/`.method`.
  if (isRoute(x)) return false
  return true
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
