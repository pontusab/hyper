/**
 * Prefixed route groups (`group()`), lazy code-split groups (`lazy()`),
 * and plain-object router trees (`fromPlainRouter()`).
 */

import type { CookieMapLike } from "../platform/types.ts"
import { BODY_RUNTIME, collectFormEntries } from "../http/request.ts"
import { parseQueryFromRawUrl } from "../http/url.ts"
import { RequestContext } from "../runtime/context.ts"
import { hasBody } from "../runtime/dispatch.ts"
import {
  type Middleware,
  applyMiddleware,
  createRouteDeriveMiddleware,
} from "../runtime/middleware.ts"
import { type StandardSchemaV1, parseQuerySync, parseStandardSync } from "../schema/standard.ts"
import { isForbiddenJsonKey } from "../security/defaults.ts"
import {
  type AppContext,
  type HandlerReturn,
  type HttpMethod,
  type InternalHandlerCtx,
  type PlainRouterConfig,
  type Route,
  type RouteGroup,
  type RouteMeta,
  toAppContext,
} from "../types.ts"
import {
  type GroupGuardOptions,
  type GroupGuardTypes,
  type GuardState,
  applyGuardToRoute,
  composeGuardState,
  safeMergeObjects,
} from "./group-guard.ts"
import type { RouteOpts } from "./hyper.ts"
import type { PathParams } from "./path-params.ts"
import {
  ALL_HTTP_METHODS,
  type GroupBuilderLike,
  flattenPlainRouter,
  isGroupBuilderLike,
  isRoute,
  joinPaths,
  normalizePrefix,
} from "./paths.ts"
import { type HandlerCtx, type InferIn, RouteBuilder, applyRouteOpts } from "./route.ts"
import type {
  AttachErrorsToRouteMap,
  InferSchemaInput,
  JoinPath,
  MergeAllRoutes,
  MergeCtx,
  MergeRoute,
  MergeRouteMaps,
  MiddlewareCtx,
  MiddlewareErrors,
  MiddlewareListErrors,
  NormalizePrefix,
  ResolveRouteOutput,
  ResponsesOutput,
  RouteDef,
  RouteFieldInput,
  RouteMap,
  RouteOptsCtx,
  RouteOptsErrors,
  RoutesFromRouteArray,
} from "./route-map.ts"

export {
  ALL_HTTP_METHODS,
  type GroupBuilderLike,
  type GroupGuardOptions,
  type GroupGuardTypes,
  isGroupBuilderLike,
  isRoute,
  joinPaths,
  normalizePrefix,
}

const BODY_CAPS = { body: BODY_RUNTIME } as const

export type LazyGroup = () => Promise<{ default: GroupBuilderLike } | GroupBuilderLike>

export type PlainRouter = PlainRouterConfig

type MergeGuardSchema<Prev, S> = S extends StandardSchemaV1
  ? unknown extends Prev
    ? InferIn<S>
    : Prev & InferIn<S>
  : Prev

type MergeGuardSchemaIn<Prev, S> = S extends StandardSchemaV1
  ? unknown extends Prev
    ? InferSchemaInput<S, InferIn<S>>
    : Prev & InferSchemaInput<S, InferIn<S>>
  : Prev

type GuardOptsErrors<O> =
  | (O extends { readonly throws: infer T } ? ResponsesOutput<T> : never)
  | (O extends { readonly use: infer U } ? MiddlewareListErrors<U> : never)

type NextGuard<G extends GroupGuardTypes, O extends GroupGuardOptions> = GroupGuardTypes<
  MergeGuardSchema<G["params"], O["params"]>,
  MergeGuardSchema<G["query"], O["query"]>,
  MergeGuardSchema<G["headers"], O["headers"]>,
  G["errors"] | GuardOptsErrors<O>
>

type NextGuardIn<G extends GroupGuardTypes, O extends GroupGuardOptions> = GroupGuardTypes<
  MergeGuardSchemaIn<G["params"], O["params"]>,
  MergeGuardSchemaIn<G["query"], O["query"]>,
  MergeGuardSchemaIn<G["headers"], O["headers"]>,
  G["errors"] | GuardOptsErrors<O>
>

type AddGuardError<G extends GroupGuardTypes, Errs> = [Errs] extends [never]
  ? G
  : GroupGuardTypes<G["params"], G["query"], G["headers"], G["errors"] | Errs>

type MergeParams<Base, Parsed> = unknown extends Parsed ? Base : Omit<Base, keyof Parsed> & Parsed

type RouteGuardParams<FullPath extends string, GParams, O> = O extends {
  readonly params: infer P
}
  ? P extends StandardSchemaV1
    ? unknown extends GParams
      ? InferIn<P>
      : Omit<GParams, keyof InferIn<P>> & InferIn<P>
    : MergeParams<PathParams<FullPath>, GParams>
  : MergeParams<PathParams<FullPath>, GParams>

type RouteGuardField<GField, O, K extends "query" | "headers"> = O extends {
  readonly [P in K]: infer S
}
  ? S extends StandardSchemaV1
    ? unknown extends GField
      ? InferIn<S>
      : GField & InferIn<S>
    : GField
  : GField

type RouteGuardBody<O> = O extends { readonly body: infer B }
  ? B extends StandardSchemaV1
    ? InferIn<B>
    : unknown
  : unknown

type RouteGuardFieldInput<GFieldIn, O, K extends "query" | "headers"> = O extends {
  readonly [P in K]: infer S
}
  ? S extends StandardSchemaV1
    ? unknown extends GFieldIn
      ? InferSchemaInput<S, InferIn<S>>
      : GFieldIn & InferSchemaInput<S, InferIn<S>>
    : GFieldIn
  : GFieldIn

type RouteGuardParamsInput<FullPath extends string, GParamsIn, O> = O extends {
  readonly params: infer P
}
  ? P extends StandardSchemaV1
    ? unknown extends GParamsIn
      ? InferSchemaInput<P, InferIn<P>>
      : Omit<GParamsIn, keyof InferSchemaInput<P, InferIn<P>>> & InferSchemaInput<P, InferIn<P>>
    : MergeParams<PathParams<FullPath>, GParamsIn>
  : MergeParams<PathParams<FullPath>, GParamsIn>

export type GroupVerbHandler<
  FullPath extends string,
  Opts extends RouteOpts | undefined,
  Ctx extends object,
  Guard extends GroupGuardTypes,
  Out extends HandlerReturn = HandlerReturn,
> = (
  ctx: HandlerCtx<
    RouteGuardParams<FullPath, Guard["params"], Opts>,
    RouteGuardField<Guard["query"], Opts, "query">,
    RouteGuardBody<Opts>,
    RouteGuardField<Guard["headers"], Opts, "headers">,
    MergeCtx<Ctx, RouteOptsCtx<Opts>>
  >,
) => Promise<Out> | Out

type WithGroupVerb<
  Ctx extends object,
  Guard extends GroupGuardTypes,
  GuardIn extends GroupGuardTypes,
  Routes extends RouteMap,
  Prefix extends string,
  M extends HttpMethod,
  Path extends string,
  Opts,
  Out,
> = GroupBuilder<
  Ctx,
  Guard,
  GuardIn,
  MergeRoute<
    Routes,
    JoinPath<Prefix, Path>,
    M,
    RouteDef<
      RouteGuardParamsInput<JoinPath<Prefix, Path>, GuardIn["params"], Opts>,
      RouteGuardFieldInput<GuardIn["query"], Opts, "query">,
      RouteFieldInput<Opts, "body">,
      RouteGuardFieldInput<GuardIn["headers"], Opts, "headers">,
      ResolveRouteOutput<
        Out,
        Opts extends { readonly responses: infer R } ? R : unknown,
        GuardIn["errors"] | RouteOptsErrors<Opts>
      >
    >
  >,
  Prefix
>

type WithGroupStaticVerb<
  Ctx extends object,
  Guard extends GroupGuardTypes,
  GuardIn extends GroupGuardTypes,
  Routes extends RouteMap,
  Prefix extends string,
  M extends HttpMethod,
  Path extends string,
> = GroupBuilder<
  Ctx,
  Guard,
  GuardIn,
  MergeRoute<
    Routes,
    JoinPath<Prefix, Path>,
    M,
    RouteDef<
      MergeParams<PathParams<JoinPath<Prefix, Path>>, GuardIn["params"]>,
      GuardIn["query"],
      unknown,
      GuardIn["headers"],
      string | GuardIn["errors"]
    >
  >,
  Prefix
>

type WithGroupAllVerbs<
  Ctx extends object,
  Guard extends GroupGuardTypes,
  GuardIn extends GroupGuardTypes,
  Routes extends RouteMap,
  Prefix extends string,
  Path extends string,
  Opts,
  Out,
> = GroupBuilder<
  Ctx,
  Guard,
  GuardIn,
  MergeAllRoutes<
    Routes,
    JoinPath<Prefix, Path>,
    RouteDef<
      RouteGuardParamsInput<JoinPath<Prefix, Path>, GuardIn["params"], Opts>,
      RouteGuardFieldInput<GuardIn["query"], Opts, "query">,
      RouteFieldInput<Opts, "body">,
      RouteGuardFieldInput<GuardIn["headers"], Opts, "headers">,
      ResolveRouteOutput<
        Out,
        Opts extends { readonly responses: infer R } ? R : unknown,
        GuardIn["errors"] | RouteOptsErrors<Opts>
      >
    >
  >,
  Prefix
>

type WithGroupAllStaticVerbs<
  Ctx extends object,
  Guard extends GroupGuardTypes,
  GuardIn extends GroupGuardTypes,
  Routes extends RouteMap,
  Prefix extends string,
  Path extends string,
> = GroupBuilder<
  Ctx,
  Guard,
  GuardIn,
  MergeAllRoutes<
    Routes,
    JoinPath<Prefix, Path>,
    RouteDef<
      MergeParams<PathParams<JoinPath<Prefix, Path>>, GuardIn["params"]>,
      GuardIn["query"],
      unknown,
      GuardIn["headers"],
      string | GuardIn["errors"]
    >
  >,
  Prefix
>

type MergeRouteFieldIn<GuardIn, RouteIn> = unknown extends GuardIn
  ? RouteIn
  : unknown extends RouteIn
    ? GuardIn
    : GuardIn & RouteIn

type MergeGuardParamIn<GParamIn, RParamIn> = unknown extends GParamIn
  ? RParamIn
  : unknown extends RParamIn
    ? GParamIn
    : {
        readonly [K in keyof GParamIn | keyof RParamIn]: K extends keyof RParamIn
          ? K extends keyof GParamIn
            ? string extends RParamIn[K]
              ? GParamIn[K]
              : RParamIn[K]
            : RParamIn[K]
          : K extends keyof GParamIn
            ? GParamIn[K]
            : never
      }

type ApplyGuardToMethodMap<MM, GIn extends GroupGuardTypes> = {
  readonly [M in keyof MM & HttpMethod]: NonNullable<MM[M]> extends RouteDef<
    infer P,
    infer Q,
    infer B,
    infer H,
    infer O
  >
    ? RouteDef<
        MergeGuardParamIn<GIn["params"], P>,
        MergeRouteFieldIn<GIn["query"], Q>,
        B,
        MergeRouteFieldIn<GIn["headers"], H>,
        O | GIn["errors"]
      >
    : never
}

type ApplyGuardToRouteMap<M extends RouteMap, GIn extends GroupGuardTypes> = {
  readonly [K in keyof M]: ApplyGuardToMethodMap<M[K], GIn>
}

interface LazyEntry {
  readonly run: () => Promise<Route[]>
  readonly middleware: Middleware[]
}

export class GroupBuilder<
  Ctx extends object = AppContext,
  Guard extends GroupGuardTypes = GroupGuardTypes,
  GuardIn extends GroupGuardTypes = GroupGuardTypes,
  Routes extends RouteMap = {},
  const Prefix extends string = "",
> implements GroupBuilderLike<Routes> {
  readonly __hyperGroupRoutes?: Routes
  readonly #prefix: string
  readonly #entries: { route: Route; middleware: Middleware[] }[] = []
  readonly #middleware: Middleware[] = []
  readonly #meta: RouteMeta = {}
  readonly #lazyEntries: LazyEntry[] = []
  #guard: GuardState = {}

  constructor(prefix = "") {
    this.#prefix = normalizePrefix(prefix)
  }

  add<const R extends readonly Route[]>(
    ...routes: R
  ): GroupBuilder<
    Ctx,
    Guard,
    GuardIn,
    MergeRouteMaps<Routes, ApplyGuardToRouteMap<RoutesFromRouteArray<R, Prefix>, GuardIn>>,
    Prefix
  > {
    for (const r of routes) {
      const guarded = applyGuardToRoute(
        {
          ...r,
          path: joinPaths(this.#prefix, r.path),
          meta: { ...this.#meta, ...r.meta },
        },
        this.#guard,
      )
      this.#entries.push({ route: guarded, middleware: [...this.#middleware] })
    }
    return this as unknown as GroupBuilder<
      Ctx,
      Guard,
      GuardIn,
      MergeRouteMaps<Routes, ApplyGuardToRouteMap<RoutesFromRouteArray<R, Prefix>, GuardIn>>,
      Prefix
    >
  }

  /** Attach middleware to every route in the group (existing and future) in registration order. */
  use<Mw extends Middleware>(
    mw: Mw,
  ): GroupBuilder<
    MergeCtx<Ctx, MiddlewareCtx<Mw>>,
    AddGuardError<Guard, MiddlewareErrors<Mw>>,
    AddGuardError<GuardIn, MiddlewareErrors<Mw>>,
    AttachErrorsToRouteMap<Routes, MiddlewareErrors<Mw>>,
    Prefix
  > {
    this.#middleware.push(mw)
    for (const e of this.#entries) e.middleware.push(mw)
    for (const l of this.#lazyEntries) l.middleware.push(mw)
    return this as unknown as GroupBuilder<
      MergeCtx<Ctx, MiddlewareCtx<Mw>>,
      AddGuardError<Guard, MiddlewareErrors<Mw>>,
      AddGuardError<GuardIn, MiddlewareErrors<Mw>>,
      AttachErrorsToRouteMap<Routes, MiddlewareErrors<Mw>>,
      Prefix
    >
  }

  /** Derive per-request typed `ctx` properties for all subsequent routes in this group. */
  derive<A extends Record<string, unknown>>(
    fn: (args: {
      readonly req: Request
      readonly url: URL
      readonly ctx: Ctx
      readonly params: MergeParams<PathParams<Prefix>, Guard["params"]>
      readonly query: Guard["query"]
      readonly headers: Guard["headers"]
      readonly cookies: () => CookieMapLike
      readonly responseHeaders: Headers
      readonly defer: (fn: () => void | Promise<unknown>) => void
    }) => A | Promise<A>,
  ): GroupBuilder<Ctx & Readonly<A>, Guard, GuardIn, Routes, Prefix> {
    this.#middleware.push(
      createRouteDeriveMiddleware(fn as unknown as (ictx: InternalHandlerCtx) => unknown),
    )
    return this as unknown as GroupBuilder<Ctx & Readonly<A>, Guard, GuardIn, Routes, Prefix>
  }

  /**
   * Apply shared schema validation (`params`, `query`, `headers`) and/or middleware (`use`).
   * - Fluent form `.guard(opts)` applies to all subsequent routes on this group.
   * - Scoped form `.guard(opts, (g) => ...)` isolates schemas, middleware, and `.derive()` to routes registered inside the callback.
   */
  guard<const O extends GroupGuardOptions>(
    opts: O,
  ): GroupBuilder<
    MergeCtx<Ctx, RouteOptsCtx<O>>,
    NextGuard<Guard, O>,
    NextGuardIn<GuardIn, O>,
    Routes,
    Prefix
  >
  guard<const O extends GroupGuardOptions, Out extends GroupBuilderLike<RouteMap> | void = void>(
    opts: O,
    fn: (
      g: GroupBuilder<
        MergeCtx<Ctx, RouteOptsCtx<O>>,
        NextGuard<Guard, O>,
        NextGuardIn<GuardIn, O>,
        {},
        Prefix
      >,
    ) => Out,
  ): GroupBuilder<
    Ctx,
    Guard,
    GuardIn,
    Out extends GroupBuilderLike<infer ChildRoutes>
      ? MergeRouteMaps<Routes, ApplyGuardToRouteMap<ChildRoutes, NextGuardIn<GuardIn, O>>>
      : Routes,
    Prefix
  >
  guard(opts: GroupGuardOptions, fn?: (g: never) => unknown): unknown {
    if (fn === undefined) {
      this.#guard = composeGuardState(this.#guard, opts)
      if (opts.use) this.#middleware.push(...opts.use)
      return this
    }

    const scoped = new GroupBuilder(this.#prefix)
    Object.assign(scoped.#meta, this.#meta)
    scoped.#guard = composeGuardState(this.#guard, opts)
    if (opts.use) scoped.#middleware.push(...opts.use)

    const returned = (fn as (g: GroupBuilder) => unknown)(scoped)
    const externalReturn = isGroupBuilderLike(returned) && returned !== scoped

    for (const r of scoped.toRouteGroup().routes) {
      this.#entries.push({ route: r, middleware: [...this.#middleware] })
    }
    for (const l of scoped.#lazyEntries) {
      const innerMw = [...l.middleware]
      this.#lazyEntries.push({
        run: async () => (await l.run()).map((r) => applyMiddleware(r, innerMw, r.path)),
        middleware: [...this.#middleware],
      })
    }

    if (externalReturn) {
      const extraGuard = { ...scoped.#guard }
      const extraMw = [...scoped.#middleware]
      const extraMeta = { ...scoped.#meta }
      const wrapRoute = (r: Route): Route =>
        applyMiddleware(
          applyGuardToRoute({ ...r, meta: { ...extraMeta, ...r.meta } }, extraGuard),
          extraMw,
          r.path,
        )
      for (const r of returned.toRouteGroup().routes) {
        this.#entries.push({ route: wrapRoute(r), middleware: [...this.#middleware] })
      }
      if (returned instanceof GroupBuilder) {
        for (const l of returned.#lazyEntries) {
          const innerMw = [...l.middleware]
          this.#lazyEntries.push({
            run: async () =>
              (await l.run()).map((r) => wrapRoute(applyMiddleware(r, innerMw, r.path))),
            middleware: [...this.#middleware],
          })
        }
      }
    }
    return this
  }

  get<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, undefined, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "GET", Path, undefined, Out>
  get<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, O, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "GET", Path, O, Out>
  get<Path extends string>(
    path: Path,
    body: string,
  ): WithGroupStaticVerb<Ctx, Guard, GuardIn, Routes, Prefix, "GET", Path>
  get(path: string, a: unknown, b?: unknown): unknown {
    return this.#addVerb("GET", path, a, b)
  }

  post<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, undefined, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "POST", Path, undefined, Out>
  post<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, O, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "POST", Path, O, Out>
  post<Path extends string>(
    path: Path,
    body: string,
  ): WithGroupStaticVerb<Ctx, Guard, GuardIn, Routes, Prefix, "POST", Path>
  post(path: string, a: unknown, b?: unknown): unknown {
    return this.#addVerb("POST", path, a, b)
  }

  put<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, undefined, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "PUT", Path, undefined, Out>
  put<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, O, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "PUT", Path, O, Out>
  put<Path extends string>(
    path: Path,
    body: string,
  ): WithGroupStaticVerb<Ctx, Guard, GuardIn, Routes, Prefix, "PUT", Path>
  put(path: string, a: unknown, b?: unknown): unknown {
    return this.#addVerb("PUT", path, a, b)
  }

  patch<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, undefined, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "PATCH", Path, undefined, Out>
  patch<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, O, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "PATCH", Path, O, Out>
  patch<Path extends string>(
    path: Path,
    body: string,
  ): WithGroupStaticVerb<Ctx, Guard, GuardIn, Routes, Prefix, "PATCH", Path>
  patch(path: string, a: unknown, b?: unknown): unknown {
    return this.#addVerb("PATCH", path, a, b)
  }

  delete<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, undefined, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "DELETE", Path, undefined, Out>
  delete<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, O, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "DELETE", Path, O, Out>
  delete<Path extends string>(
    path: Path,
    body: string,
  ): WithGroupStaticVerb<Ctx, Guard, GuardIn, Routes, Prefix, "DELETE", Path>
  delete(path: string, a: unknown, b?: unknown): unknown {
    return this.#addVerb("DELETE", path, a, b)
  }

  head<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, undefined, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "HEAD", Path, undefined, Out>
  head<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, O, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "HEAD", Path, O, Out>
  head<Path extends string>(
    path: Path,
    body: string,
  ): WithGroupStaticVerb<Ctx, Guard, GuardIn, Routes, Prefix, "HEAD", Path>
  head(path: string, a: unknown, b?: unknown): unknown {
    return this.#addVerb("HEAD", path, a, b)
  }

  options<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, undefined, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "OPTIONS", Path, undefined, Out>
  options<
    Path extends string,
    const O extends RouteOpts,
    Out extends HandlerReturn = HandlerReturn,
  >(
    path: Path,
    opts: O,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, O, Ctx, Guard, Out>,
  ): WithGroupVerb<Ctx, Guard, GuardIn, Routes, Prefix, "OPTIONS", Path, O, Out>
  options<Path extends string>(
    path: Path,
    body: string,
  ): WithGroupStaticVerb<Ctx, Guard, GuardIn, Routes, Prefix, "OPTIONS", Path>
  options(path: string, a: unknown, b?: unknown): unknown {
    return this.#addVerb("OPTIONS", path, a, b)
  }

  /** Register the same handler across all 7 HTTP methods (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`). */
  all<Path extends string, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, undefined, Ctx, Guard, Out>,
  ): WithGroupAllVerbs<Ctx, Guard, GuardIn, Routes, Prefix, Path, undefined, Out>
  all<Path extends string, const O extends RouteOpts, Out extends HandlerReturn = HandlerReturn>(
    path: Path,
    opts: O,
    handler: GroupVerbHandler<JoinPath<Prefix, Path>, O, Ctx, Guard, Out>,
  ): WithGroupAllVerbs<Ctx, Guard, GuardIn, Routes, Prefix, Path, O, Out>
  all<Path extends string>(
    path: Path,
    body: string,
  ): WithGroupAllStaticVerbs<Ctx, Guard, GuardIn, Routes, Prefix, Path>
  all(path: string, a: unknown, b?: unknown): unknown {
    for (const method of ALL_HTTP_METHODS) {
      this.#addVerb(method, path, a, b)
    }
    return this
  }

  #addVerb(method: HttpMethod, path: string, optsOrHandler: unknown, maybeHandler?: unknown): this {
    const fullPath = joinPaths(this.#prefix, path)

    if (typeof optsOrHandler === "string" && maybeHandler === undefined) {
      const caps = hasBody(method) ? BODY_CAPS : undefined
      const staticRoute = new RouteBuilder(method, fullPath, undefined, caps).staticResponse(
        new Response(optsOrHandler, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      )
      const guarded = applyGuardToRoute(
        { ...staticRoute, meta: { ...this.#meta, ...staticRoute.meta } },
        this.#guard,
      )
      this.#entries.push({ route: guarded, middleware: [...this.#middleware] })
      return this
    }

    const opts = maybeHandler !== undefined ? (optsOrHandler as RouteOpts) : undefined
    const handler = (maybeHandler ?? optsOrHandler) as (
      ctx: HandlerCtx,
    ) => HandlerReturn | Promise<HandlerReturn>

    const caps = hasBody(method) || opts?.rawBody === true ? BODY_CAPS : undefined
    let builder: RouteBuilder = new RouteBuilder(method, fullPath, undefined, caps)
    if (opts) builder = applyRouteOpts(builder, opts)

    const builtRoute = builder.handle(handler)
    const guarded = applyGuardToRoute(
      { ...builtRoute, meta: { ...this.#meta, ...builtRoute.meta } },
      this.#guard,
    )
    this.#entries.push({ route: guarded, middleware: [...this.#middleware] })
    return this
  }

  meta(meta: RouteMeta): this {
    Object.assign(this.#meta, meta)
    for (const e of this.#entries) e.route = { ...e.route, meta: { ...meta, ...e.route.meta } }
    return this
  }

  prefix<const More extends string>(
    more: More,
  ): GroupBuilder<AppContext, GroupGuardTypes, GroupGuardTypes, {}, JoinPath<Prefix, More>> {
    return new GroupBuilder<
      AppContext,
      GroupGuardTypes,
      GroupGuardTypes,
      {},
      JoinPath<Prefix, More>
    >(joinPaths(this.#prefix, more))
  }

  merge<ORoutes extends RouteMap>(
    other: GroupBuilderLike<ORoutes>,
  ): GroupBuilder<
    Ctx,
    Guard,
    GuardIn,
    MergeRouteMaps<Routes, ApplyGuardToRouteMap<ORoutes, GuardIn>>,
    Prefix
  > {
    for (const r of other.toRouteGroup().routes) {
      this.#entries.push({
        route: applyGuardToRoute({ ...r, meta: { ...this.#meta, ...r.meta } }, this.#guard),
        middleware: [...this.#middleware],
      })
    }
    if (other instanceof GroupBuilder && other.#lazyEntries.length > 0) {
      const capturedGuard = { ...this.#guard }
      const capturedMeta = { ...this.#meta }
      for (const l of other.#lazyEntries) {
        const innerMw = [...l.middleware]
        this.#lazyEntries.push({
          run: async () =>
            (await l.run()).map((r) => {
              const inner = applyMiddleware(r, innerMw, r.path)
              return applyGuardToRoute(
                { ...inner, meta: { ...capturedMeta, ...inner.meta } },
                capturedGuard,
              )
            }),
          middleware: [...this.#middleware],
        })
      }
    }
    return this as unknown as GroupBuilder<
      Ctx,
      Guard,
      GuardIn,
      MergeRouteMaps<Routes, ApplyGuardToRouteMap<ORoutes, GuardIn>>,
      Prefix
    >
  }

  lazy(loader: LazyGroup): this {
    const capturedGuard = { ...this.#guard }
    const capturedMeta = { ...this.#meta }
    this.#lazyEntries.push({
      run: async () => {
        const mod = await loader()
        const g = "default" in mod ? mod.default : mod
        if (g instanceof GroupBuilder) await g.resolve()
        return g
          .toRouteGroup()
          .routes.map((r) =>
            applyGuardToRoute({ ...r, meta: { ...capturedMeta, ...r.meta } }, capturedGuard),
          )
      },
      middleware: [...this.#middleware],
    })
    return this
  }

  async resolve(): Promise<void> {
    const pending = this.#lazyEntries.splice(0, this.#lazyEntries.length)
    for (const entry of pending) {
      for (const r of await entry.run()) {
        this.#entries.push({ route: r, middleware: [...entry.middleware] })
      }
    }
  }

  /** Materialize the flattened `RouteGroup` (named distinctly from `.build()` for Bun `--trim`). */
  toRouteGroup(): RouteGroup {
    return {
      prefix: this.#prefix,
      routes: this.#entries.map((e) => applyMiddleware(e.route, e.middleware, e.route.path)),
    }
  }

  build(): RouteGroup {
    return this.toRouteGroup()
  }

  /** Invoke a matched route in the group directly, including group middleware and schemas. */
  async call<T = unknown>(
    method: string,
    path: string,
    input: {
      readonly params?: Record<string, unknown>
      readonly query?: Record<string, unknown>
      readonly body?: unknown
      readonly headers?: Record<string, string>
      readonly req?: Request
    } = {},
  ): Promise<T> {
    const { routes } = this.toRouteGroup()
    const full = joinPaths("", path)
    const match = routes.find((r) => r.method === method.toUpperCase() && r.path === full)
    if (!match) throw new Error(`group.call: no route ${method} ${full}`)
    const req =
      input.req ??
      new Request(`http://local${full}`, {
        method,
        ...(input.headers !== undefined && { headers: input.headers }),
      })
    const rawParams = input.params ? safeMergeObjects({}, input.params) : {}
    const resolvedParams = (
      match.params ? await parseStandardSync(match.params, rawParams) : rawParams
    ) as Record<string, string>
    const resolvedQuery = match.query
      ? input.query !== undefined
        ? await parseStandardSync(match.query, safeMergeObjects({}, input.query))
        : await parseQuerySync(match.query["~standard"], parseQueryFromRawUrl(req.url))
      : input.query !== undefined
        ? safeMergeObjects({}, input.query)
        : undefined
    let rawHeaders: Record<string, string> | undefined
    if (match.headers || input.headers !== undefined) {
      rawHeaders = {}
      if (input.headers !== undefined) {
        for (const [k, v] of Object.entries(input.headers)) {
          const lk = k.toLowerCase()
          if (!isForbiddenJsonKey(lk)) rawHeaders[lk] = v
        }
      } else {
        req.headers.forEach((v, k) => {
          if (!isForbiddenJsonKey(k)) rawHeaders![k] = v
        })
      }
    }
    const resolvedHeaders = match.headers
      ? await parseStandardSync(match.headers, rawHeaders ?? {})
      : rawHeaders
    let rawBody: unknown = input.body
    if (match.body && (rawBody instanceof FormData || rawBody instanceof URLSearchParams)) {
      rawBody = collectFormEntries(rawBody)
    }
    const resolvedBody = match.body ? await parseStandardSync(match.body, rawBody) : rawBody
    const ictx = new RequestContext(req, resolvedParams, toAppContext({}), resolvedBody)
    if (resolvedQuery !== undefined) ictx.setParsedQuery(resolvedQuery)
    if (resolvedHeaders !== undefined) ictx.setParsedHeaders(resolvedHeaders)
    try {
      const result = await match.handler(ictx)
      return (result instanceof Response ? ictx.applyResponseSideEffects(result) : result) as T
    } finally {
      ictx.flushDeferred()
    }
  }
}

export function group<const Prefix extends string = "">(
  prefix?: Prefix,
): GroupBuilder<AppContext, GroupGuardTypes, GroupGuardTypes, {}, NormalizePrefix<Prefix>> {
  return new GroupBuilder<
    AppContext,
    GroupGuardTypes,
    GroupGuardTypes,
    {},
    NormalizePrefix<Prefix>
  >(prefix)
}

export function lazy(loader: LazyGroup): GroupBuilder {
  return new GroupBuilder().lazy(loader)
}

export function fromPlainRouter(router: PlainRouterConfig, prefix = ""): GroupBuilder {
  const g = new GroupBuilder(prefix)
  for (const r of flattenPlainRouter(router)) g.add(r)
  return g
}
