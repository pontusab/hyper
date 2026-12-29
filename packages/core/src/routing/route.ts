/**
 * Immutable fluent route builder (`route.get(...).params(...).handle(...)`).
 */

import type { CookieMapLike } from "../platform/types.ts"
import {
  type Middleware,
  compileRouteChain,
  createRouteDeriveMiddleware,
  explicitMiddlewareTag,
} from "../runtime/middleware.ts"
import type { StandardSchemaV1 } from "../schema/standard.ts"
import type {
  InferSchemaInput,
  MergeCtx,
  MergeRespMaps,
  MiddlewareCtx,
  MiddlewareErrors,
  ResolveRouteOutput,
  ResponsesOutput,
} from "./route-map.ts"
import type {
  AppContext,
  HandlerReturn,
  HttpMethod,
  InternalHandlerCtx,
  Route,
  RouteCapabilities,
  RouteExample,
  RouteHandler,
  RouteMeta,
} from "../types.ts"

export interface BuilderState {
  readonly params?: StandardSchemaV1
  readonly query?: StandardSchemaV1
  readonly body?: StandardSchemaV1
  readonly headers?: StandardSchemaV1
  readonly meta: RouteMeta
  readonly middleware: readonly Middleware[]
  readonly errors?: Record<string, StandardSchemaV1>
  readonly responses?: Record<number, StandardSchemaV1>
  readonly throws?: Record<number, StandardSchemaV1>
}

export type InferIn<S> = S extends StandardSchemaV1<infer _I, infer O> ? O : unknown

export interface HandlerCtx<
  Params = unknown,
  Query = unknown,
  Body = unknown,
  HeadersT = unknown,
  Ctx extends object = AppContext,
> {
  readonly req: Request
  readonly url: URL
  readonly params: Params
  readonly query: Query
  readonly body: Body
  readonly headers: HeadersT
  readonly cookies: () => CookieMapLike
  /** Outgoing response headers flushed automatically onto the returned `Response`. */
  readonly responseHeaders: Headers
  /** Decorated and derived app context (`ctx.db`, `ctx.user`, etc.). */
  readonly ctx: Ctx
  /** Schedule a non-blocking task to run in FIFO order after the response is finalized (drained on `dispose()` / shutdown). */
  readonly defer: (fn: () => void | Promise<unknown>) => void
}

/** Compile-time typed route carrying inferred input/output shapes with zero runtime overhead. */
export interface TypedRoute<
  M extends HttpMethod = HttpMethod,
  Params = unknown,
  Query = unknown,
  Body = unknown,
  HeadersT = unknown,
  Output = unknown,
  Path extends string = string,
> extends Route<M> {
  readonly __hyperRoute?: {
    readonly method: M
    readonly path: Path
    readonly params: Params
    readonly query: Query
    readonly body: Body
    readonly headers: HeadersT
    readonly output: Output
  }
}

type TypedHandler<P, Q, B, H, Ctx extends object, O extends HandlerReturn> = (
  ctx: HandlerCtx<P, Q, B, H, Ctx>,
) => Promise<O> | O

function assertNonNegative(name: string, n: number): void {
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`route.${name}(${n}): must be a non-negative finite number`)
  }
}

export interface RouteInputs<
  Params = unknown,
  Query = unknown,
  Body = unknown,
  HeadersT = unknown,
> {
  readonly params: Params
  readonly query: Query
  readonly body: Body
  readonly headers: HeadersT
}

type SchemaIn<S> = InferSchemaInput<S, InferIn<S>>

type ReplaceIn<In extends RouteInputs, K extends keyof RouteInputs, V> = RouteInputs<
  K extends "params" ? V : In["params"],
  K extends "query" ? V : In["query"],
  K extends "body" ? V : In["body"],
  K extends "headers" ? V : In["headers"]
>

export interface RouteOptsLike {
  readonly params?: StandardSchemaV1 | undefined
  readonly query?: StandardSchemaV1 | undefined
  readonly body?: StandardSchemaV1 | undefined
  readonly headers?: StandardSchemaV1 | undefined
  readonly meta?: RouteMeta | undefined
  readonly use?: readonly Middleware[] | undefined
  readonly responses?: Record<number, StandardSchemaV1> | undefined
  readonly bodyLimitBytes?: number | undefined
  readonly rawBody?: boolean | undefined
  readonly throws?: Record<number, StandardSchemaV1> | undefined
  readonly errors?: Record<string, StandardSchemaV1> | undefined
}

/** Shared option cascade from `RouteOpts` onto a `RouteBuilder` (reused by `Hyper` and `GroupBuilder`). */
export function applyRouteOpts(builder: RouteBuilder, opts: RouteOptsLike): RouteBuilder {
  let out = builder
  if (opts.params) out = out.params(opts.params)
  if (opts.query) out = out.query(opts.query)
  if (opts.body) out = out.body(opts.body)
  if (opts.headers) out = out.headers(opts.headers)
  if (opts.meta) out = out.meta(opts.meta)
  if (opts.responses) out = out.responses(opts.responses)
  if (opts.bodyLimitBytes !== undefined) out = out.bodyLimit(opts.bodyLimitBytes)
  if (opts.rawBody) out = out.rawBody()
  if (opts.throws) out = out.throws(opts.throws)
  if (opts.errors) out = out.errors(opts.errors)
  if (opts.use) for (const mw of opts.use) out = out.use(mw)
  return out
}

export class RouteBuilder<
  M extends HttpMethod = HttpMethod,
  Params = unknown,
  Query = unknown,
  Body = unknown,
  HeadersT = unknown,
  Ctx extends object = AppContext,
  Path extends string = string,
  RouteIn extends RouteInputs = RouteInputs<Params, Query, Body, HeadersT>,
  RespMap = unknown,
  ErrOut = never,
> {
  readonly #method: M
  readonly #path: Path
  readonly #state: BuilderState
  readonly #caps: RouteCapabilities | undefined

  constructor(
    method: M,
    path: Path,
    state: BuilderState = { meta: {}, middleware: [] },
    capabilities?: RouteCapabilities,
  ) {
    this.#method = method
    this.#path = path
    this.#state = state
    this.#caps = capabilities
  }

  #clone<
    P2 = Params,
    Q2 = Query,
    B2 = Body,
    H2 = HeadersT,
    C2 extends object = Ctx,
    In2 extends RouteInputs = RouteIn,
    R2 = RespMap,
    E2 = ErrOut,
  >(patch: Partial<BuilderState>): RouteBuilder<M, P2, Q2, B2, H2, C2, Path, In2, R2, E2> {
    return new RouteBuilder(this.#method, this.#path, { ...this.#state, ...patch }, this.#caps)
  }

  #meta(
    patch: Partial<RouteMeta>,
  ): RouteBuilder<M, Params, Query, Body, HeadersT, Ctx, Path, RouteIn, RespMap, ErrOut> {
    return this.#clone({ meta: { ...this.#state.meta, ...patch } })
  }

  params<S extends StandardSchemaV1>(
    s: S,
  ): RouteBuilder<
    M,
    InferIn<S>,
    Query,
    Body,
    HeadersT,
    Ctx,
    Path,
    ReplaceIn<RouteIn, "params", SchemaIn<S>>,
    RespMap,
    ErrOut
  > {
    return this.#clone({ params: s })
  }

  query<S extends StandardSchemaV1>(
    s: S,
  ): RouteBuilder<
    M,
    Params,
    InferIn<S>,
    Body,
    HeadersT,
    Ctx,
    Path,
    ReplaceIn<RouteIn, "query", SchemaIn<S>>,
    RespMap,
    ErrOut
  > {
    return this.#clone({ query: s })
  }

  body<S extends StandardSchemaV1>(
    s: S,
  ): RouteBuilder<
    M,
    Params,
    Query,
    InferIn<S>,
    HeadersT,
    Ctx,
    Path,
    ReplaceIn<RouteIn, "body", SchemaIn<S>>,
    RespMap,
    ErrOut
  > {
    return this.#clone({ body: s })
  }

  headers<S extends StandardSchemaV1>(
    s: S,
  ): RouteBuilder<
    M,
    Params,
    Query,
    Body,
    InferIn<S>,
    Ctx,
    Path,
    ReplaceIn<RouteIn, "headers", SchemaIn<S>>,
    RespMap,
    ErrOut
  > {
    return this.#clone({ headers: s })
  }

  meta(
    meta: RouteMeta,
  ): RouteBuilder<M, Params, Query, Body, HeadersT, Ctx, Path, RouteIn, RespMap, ErrOut> {
    return this.#meta(meta)
  }

  /** Mark deprecated — emits `Deprecation` / `Sunset` headers and flags OpenAPI + client docs. */
  deprecated(
    opts: boolean | { readonly reason?: string; readonly sunset?: Date | string } = true,
  ): RouteBuilder<M, Params, Query, Body, HeadersT, Ctx, Path, RouteIn, RespMap, ErrOut> {
    const sunset =
      typeof opts === "object" && opts.sunset !== undefined
        ? opts.sunset instanceof Date
          ? opts.sunset.toUTCString()
          : opts.sunset
        : undefined
    const value: RouteMeta["deprecated"] =
      typeof opts === "boolean"
        ? opts
        : { ...(opts.reason !== undefined && { reason: opts.reason }), ...(sunset && { sunset }) }
    const headers: Record<string, string> = { ...this.#state.meta.headers }
    if (sunset) headers.Sunset = sunset
    else if (value) headers.Deprecation = "true"
    return this.#meta({ deprecated: value, headers })
  }

  version(
    v: string,
  ): RouteBuilder<M, Params, Query, Body, HeadersT, Ctx, Path, RouteIn, RespMap, ErrOut> {
    return this.#meta({ version: v })
  }

  example(
    ex: RouteExample,
  ): RouteBuilder<M, Params, Query, Body, HeadersT, Ctx, Path, RouteIn, RespMap, ErrOut> {
    return this.#meta({ examples: [...(this.#state.meta.examples ?? []), ex] })
  }

  /** Per-route timeout in ms (overrides `security.requestTimeoutMs`). */
  timeout(
    ms: number,
  ): RouteBuilder<M, Params, Query, Body, HeadersT, Ctx, Path, RouteIn, RespMap, ErrOut> {
    assertNonNegative("timeout", ms)
    return this.#meta({ timeoutMs: ms })
  }

  /** Maximum body size in bytes (overrides `security.bodyLimitBytes`). */
  bodyLimit(
    bytes: number,
  ): RouteBuilder<M, Params, Query, Body, HeadersT, Ctx, Path, RouteIn, RespMap, ErrOut> {
    assertNonNegative("bodyLimit", bytes)
    return this.#meta({ bodyLimitBytes: bytes })
  }

  /** Skip automatic body parsing so the handler can stream `req.body` directly. */
  rawBody(): RouteBuilder<M, Params, Query, Body, HeadersT, Ctx, Path, RouteIn, RespMap, ErrOut> {
    return this.#meta({ rawBody: true })
  }

  /** Mount a constant `Response` natively on `Bun.serve({ routes })` for zero-JS serving. */
  staticResponse(res: Response): Route<M> {
    const base: RouteHandler = () => res.clone()
    return this.#finish(base, res)
  }

  /**
   * Pre-serialize a constant JSON `Response` mounted natively on `Bun.serve({ routes })`.
   * Security headers are applied (or stripped) by the app's own `security` config, so
   * this stays neutral rather than baking in headers a headers-off app would have to undo.
   */
  staticJson<T = unknown>(
    body: T,
    status = 200,
  ): TypedRoute<
    M,
    RouteIn["params"],
    RouteIn["query"],
    RouteIn["body"],
    RouteIn["headers"],
    T | ErrOut,
    Path
  > {
    return this.staticResponse(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
    ) as TypedRoute<
      M,
      RouteIn["params"],
      RouteIn["query"],
      RouteIn["body"],
      RouteIn["headers"],
      T | ErrOut,
      Path
    >
  }

  actionable(): RouteBuilder<
    M,
    Params,
    Query,
    Body,
    HeadersT,
    Ctx,
    Path,
    RouteIn,
    RespMap,
    ErrOut
  > {
    return this.#meta({ action: true })
  }

  use<Mw extends Middleware>(
    mw: Mw,
  ): RouteBuilder<
    M,
    Params,
    Query,
    Body,
    HeadersT,
    MergeCtx<Ctx, MiddlewareCtx<Mw>>,
    Path,
    RouteIn,
    RespMap,
    ErrOut | MiddlewareErrors<Mw>
  > {
    return this.#clone<
      Params,
      Query,
      Body,
      HeadersT,
      MergeCtx<Ctx, MiddlewareCtx<Mw>>,
      RouteIn,
      RespMap,
      ErrOut | MiddlewareErrors<Mw>
    >({ middleware: [...this.#state.middleware, mw] })
  }

  /** Derive per-request typed `ctx` properties scoped to this route (runs in `.use()` order). */
  derive<A extends Record<string, unknown>>(
    fn: (args: {
      readonly req: Request
      readonly url: URL
      readonly ctx: Ctx
      readonly params: Params
      readonly query: Query
      readonly headers: HeadersT
      readonly cookies: () => CookieMapLike
      readonly responseHeaders: Headers
      readonly defer: (fn: () => void | Promise<unknown>) => void
    }) => A | Promise<A>,
  ): RouteBuilder<
    M,
    Params,
    Query,
    Body,
    HeadersT,
    Ctx & Readonly<A>,
    Path,
    RouteIn,
    RespMap,
    ErrOut
  > {
    return this.#clone<Params, Query, Body, HeadersT, Ctx & Readonly<A>, RouteIn, RespMap, ErrOut>({
      middleware: [
        ...this.#state.middleware,
        createRouteDeriveMiddleware(fn as unknown as (ictx: InternalHandlerCtx) => unknown),
      ],
    })
  }

  responses<const R extends Record<number, StandardSchemaV1>>(
    map: R,
  ): RouteBuilder<
    M,
    Params,
    Query,
    Body,
    HeadersT,
    Ctx,
    Path,
    RouteIn,
    MergeRespMaps<RespMap, R>,
    ErrOut
  > {
    return this.#clone<
      Params,
      Query,
      Body,
      HeadersT,
      Ctx,
      RouteIn,
      MergeRespMaps<RespMap, R>,
      ErrOut
    >({
      responses: { ...this.#state.responses, ...map },
    })
  }

  throws<const T extends Record<number, StandardSchemaV1>>(
    map: T,
  ): RouteBuilder<
    M,
    Params,
    Query,
    Body,
    HeadersT,
    Ctx,
    Path,
    RouteIn,
    RespMap,
    ErrOut | ResponsesOutput<T>
  > {
    return this.#clone<
      Params,
      Query,
      Body,
      HeadersT,
      Ctx,
      RouteIn,
      RespMap,
      ErrOut | ResponsesOutput<T>
    >({ throws: { ...this.#state.throws, ...map } })
  }

  errors(
    map: Record<string, StandardSchemaV1>,
  ): RouteBuilder<M, Params, Query, Body, HeadersT, Ctx, Path, RouteIn, RespMap, ErrOut> {
    return this.#clone({ errors: { ...this.#state.errors, ...map } })
  }

  handle<O extends HandlerReturn = HandlerReturn>(
    fn: TypedHandler<Params, Query, Body, HeadersT, Ctx, O>,
  ): TypedRoute<
    M,
    RouteIn["params"],
    RouteIn["query"],
    RouteIn["body"],
    RouteIn["headers"],
    ResolveRouteOutput<O, RespMap, ErrOut>,
    Path
  > {
    return this.#finish(fn as unknown as RouteHandler)
  }

  #finish(raw: RouteHandler, staticRes?: Response): Route<M> {
    const { middleware, ...rest } = this.#state
    const hasMw = middleware.length > 0
    const handler = hasMw ? compileRouteChain(middleware, raw, this.#path) : raw
    const tags = hasMw
      ? middleware
          .map((m) => explicitMiddlewareTag(m) ?? (staticRes ? m.name || "middleware" : undefined))
          .filter((t): t is string => typeof t === "string")
      : []
    return {
      ...rest,
      method: this.#method,
      path: this.#path,
      handler,
      ...(tags.length > 0 && { middlewareTags: tags }),
      ...(this.#caps !== undefined && { capabilities: this.#caps }),
      ...(staticRes !== undefined && !hasMw
        ? { kind: "static" as const, staticResponse: staticRes }
        : { kind: "fn" as const }),
    }
  }
}

export * as route from "./verbs.ts"
