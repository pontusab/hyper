/**
 * Route-map type extraction and TanStack Query v5 option types for `@hyper/tanstack-query`.
 *
 * Uses O(1) flat `RouteMap` lookups derived solely from `typeof app` — zero recursive
 * proxy types, zero server code imported into the browser bundle.
 */

import type {
  ExtractAppRoutes,
  FetchLike,
  FetchTransportConfig,
  HyperRpcError,
  RpcClient,
  SseClientEventOf,
  StatusResult,
  Transport,
} from "@hyper/client"
import type {
  HttpMethod,
  RouteDef,
  RouteMap,
  SseEvent,
  SseResponse,
  TypedResponse,
} from "@hyper/core"
import type {
  DataTag,
  InfiniteData,
  MutationOptions,
  QueryFilters,
  QueryKey,
  QueryObserverOptions,
  SkipToken,
  WithRequired,
} from "@tanstack/query-core"

/** Structural query / mutation key tuple compatible with TanStack Query v5. */
export type HyperQueryKey = readonly unknown[]

/** TanStack Query `queryKey` branded with `DataTag` for typed `QueryClient.getQueryData/setQueryData`. */
export type TaggedQueryKey<Data, Err = HyperRpcError> = DataTag<HyperQueryKey, Data, Err>

type IsUnknown<T> = unknown extends T ? true : false

type IsEmptyObjectSingle<T> = keyof T extends never
  ? true
  : [T[keyof T]] extends [never]
    ? true
    : false

type IsEmptyObject<T> = [T] extends [never]
  ? true
  : (T extends unknown ? IsEmptyObjectSingle<T> : never) extends true
    ? true
    : false

type HasRequiredKeysSingle<T> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? never : K
}[keyof T] extends never
  ? false
  : true

/** True when an object type has at least one required property. */
export type HasRequiredKeys<T> = [T] extends [never]
  ? false
  : (T extends unknown ? HasRequiredKeysSingle<T> : never) extends true
    ? true
    : false

type Simplify<T> = { [K in keyof T]: T[K] } & {}

type ParamInputOf<P> =
  IsUnknown<P> extends true
    ? Record<string, string | number>
    : {
        readonly [K in keyof P]: string extends P[K] ? string | number : P[K]
      }

type ParamsPart<P> =
  IsUnknown<P> extends true
    ? { readonly params?: Record<string, string | number> }
    : IsEmptyObject<P> extends true
      ? {}
      : { readonly params: ParamInputOf<P> }

type FieldPart<Key extends string, T, Fallback> =
  IsUnknown<T> extends true
    ? { readonly [K in Key]?: Fallback }
    : IsEmptyObject<T> extends true
      ? {}
      : HasRequiredKeys<T> extends true
        ? { readonly [K in Key]: T }
        : { readonly [K in Key]?: T }

type HasBlobField<T> = T extends object
  ? true extends {
      [K in keyof T]: Extract<T[K], Blob | readonly Blob[]> extends never ? false : true
    }[keyof T]
    ? true
    : false
  : false

type ClientBodyInput<B> =
  HasBlobField<B> extends true
    ? B | FormData
    : B extends object
      ? B extends readonly unknown[] | Blob | ArrayBuffer | ArrayBufferView | ReadableStream | Date
        ? B
        : B | FormData | URLSearchParams
      : B

type BodyPart<M extends HttpMethod, B> = M extends "GET" | "HEAD"
  ? {}
  : IsUnknown<B> extends true
    ? { readonly body?: unknown }
    : undefined extends B
      ? { readonly body?: ClientBodyInput<Exclude<B, undefined>> }
      : { readonly body: ClientBodyInput<B> }

type HasSseOutput<O> = [
  Extract<Awaited<O>, SseResponse<SseEvent<unknown>, "text" | "json">>,
] extends [never]
  ? false
  : true

/** Extract every path from `Routes` that defines HTTP method `M`. */
export type PathsForMethod<Routes extends RouteMap, M extends HttpMethod> = {
  [P in keyof Routes & string]: M extends keyof Routes[P]
    ? Routes[P][M] extends RouteDef
      ? P
      : never
    : never
}[keyof Routes & string]

/** Extract every `GET` path from `Routes`. */
export type GetPaths<Routes extends RouteMap> = PathsForMethod<Routes, "GET">

/** Extract every `GET` path from `Routes` that returns an SSE stream (`sse` / `sseJson`). */
export type SseGetPaths<Routes extends RouteMap> = {
  [P in GetPaths<Routes>]: RouteDefOf<Routes, P, "GET"> extends RouteDef<
    unknown,
    unknown,
    unknown,
    unknown,
    infer O
  >
    ? HasSseOutput<O> extends true
      ? P
      : never
    : never
}[GetPaths<Routes>]

/** Mutation HTTP methods available on `Routes` (excludes `GET` and `HEAD`). */
export type MutationHttpMethod = Exclude<HttpMethod, "GET" | "HEAD">

/** Extract the mutation HTTP methods actually registered on `Routes`. */
export type MutationMethods<Routes extends RouteMap> = {
  [M in MutationHttpMethod]: [PathsForMethod<Routes, M>] extends [never] ? never : M
}[MutationHttpMethod]

/** Look up the `RouteDef` for `(P, M)` in O(1). */
export type RouteDefOf<
  Routes extends RouteMap,
  P extends keyof Routes,
  M extends HttpMethod,
> = M extends keyof Routes[P] ? (Routes[P][M] extends RouteDef ? Routes[P][M] : never) : never

/** Typed request input (`params`, `query`, `body`, `headers`, `maxEventBytes`) for a route. */
export type RouteInputOf<Def extends RouteDef, M extends HttpMethod> = Simplify<
  ParamsPart<Def["params"]> &
    FieldPart<"query", Def["query"], Record<string, unknown>> &
    BodyPart<M, Def["body"]> &
    FieldPart<"headers", Def["headers"], Record<string, string>> &
    (HasSseOutput<Def["output"]> extends true ? { readonly maxEventBytes?: number } : {})
>

/** Optional request input shape used for query key / filter scoping (allows partial matching). */
export type RouteKeyInputOf<Def extends RouteDef> = Simplify<
  ParamsPart<Def["params"]> & FieldPart<"query", Def["query"], Record<string, unknown>>
>

type UnwrapOutputBranch<U> = U extends unknown
  ? "__hyper" extends keyof U
    ? U extends TypedResponse<infer S, infer B>
      ? S extends
          | 400
          | 401
          | 402
          | 403
          | 404
          | 405
          | 406
          | 407
          | 408
          | 409
          | 410
          | 411
          | 412
          | 413
          | 414
          | 415
          | 416
          | 417
          | 418
          | 421
          | 422
          | 423
          | 424
          | 425
          | 426
          | 428
          | 429
          | 431
          | 451
          | 500
          | 501
          | 502
          | 503
          | 504
          | 505
          | 506
          | 507
          | 508
          | 510
          | 511
        ? never
        : B
      : never
    : U extends SseResponse<infer E, infer Mode>
      ? AsyncIterable<SseClientEventOf<E, Mode>>
      : U
  : never

/** Extract the 2xx success payload type for a route. */
export type RouteDataOf<Def extends RouteDef> = UnwrapOutputBranch<Awaited<Def["output"]>>

/** Extract the typed error union (including `.throws()` statuses) for a route. */
export type RouteErrorOf<Def extends RouteDef> =
  Extract<StatusResult<Def["output"]>, { readonly ok: false }> extends { readonly error: infer E }
    ? E
    : HyperRpcError

/** Extract the SSE event type yielded by a streaming route. */
export type RouteStreamEventOf<Def extends RouteDef> =
  RouteDataOf<Def> extends AsyncIterable<infer E> ? E : never

/** TanStack Query options allowed alongside Hyper route inputs in `hyper.query()`. */
export type HyperQueryExtraOptions<Data, Err, TData = Data> = Omit<
  QueryObserverOptions<Data, Err, TData, Data, HyperQueryKey>,
  "queryKey" | "queryFn" | "suspense"
>

/** Return type of `hyper.query()` when `skipToken` is NOT passed (compatible with `useQuery` and `useSuspenseQuery`). */
export type HyperQueryOptionsResult<Data, Err, TData = Data> = Omit<
  QueryObserverOptions<Data, Err, TData, Data, HyperQueryKey>,
  "queryKey" | "queryFn" | "suspense"
> & {
  readonly queryKey: TaggedQueryKey<Data, Err>
  readonly queryFn: Exclude<
    QueryObserverOptions<Data, Err, TData, Data, HyperQueryKey>["queryFn"],
    SkipToken | undefined
  >
}

/** Return type of `hyper.query()` when `skipToken` MAY be passed (compatible with `useQuery`). */
export type HyperSkippableQueryOptionsResult<Data, Err, TData = Data> = Omit<
  QueryObserverOptions<Data, Err, TData, Data, HyperQueryKey>,
  "queryKey" | "suspense"
> & {
  readonly queryKey: TaggedQueryKey<Data, Err>
}

/** Configuration accepted by `hyper.infiniteQuery()`. */
export type HyperInfiniteQueryOptions<
  Input,
  KeyInput,
  Data,
  Err,
  PageParam,
  TData = InfiniteData<Data, PageParam>,
> = Omit<
  QueryObserverOptions<Data, Err, TData, InfiniteData<Data, PageParam>, HyperQueryKey, PageParam>,
  "queryKey" | "queryFn" | "suspense"
> & {
  /** Initial page parameter passed to the first `input(initialPageParam)` call. */
  readonly initialPageParam: PageParam
  /** Derive the next page parameter from the last fetched page, or `undefined`/`null` when exhausted. */
  readonly getNextPageParam: (
    lastPage: Data,
    allPages: Array<Data>,
    lastPageParam: PageParam,
    allPageParams: Array<PageParam>,
  ) => PageParam | undefined | null
  /** Optional reverse pagination cursor extractor. */
  readonly getPreviousPageParam?: (
    firstPage: Data,
    allPages: Array<Data>,
    firstPageParam: PageParam,
    allPageParams: Array<PageParam>,
  ) => PageParam | undefined | null
  /** Map each `pageParam` into the route's typed input (e.g. `(cursor) => ({ query: { cursor } })`). */
  readonly input: (pageParam: PageParam) => Input
  /** Optional static filter input included in the query key so filtered feeds keep separate caches. */
  readonly queryKeyInput?: Partial<KeyInput>
  /** Maximum number of pages retained in the infinite cache. */
  readonly maxPages?: number
}

/** Return type of `hyper.infiniteQuery()` carrying TanStack Query's `DataTag`. */
export type HyperInfiniteQueryResult<
  Data,
  Err,
  PageParam,
  TData = InfiniteData<Data, PageParam>,
> = Omit<
  QueryObserverOptions<Data, Err, TData, InfiniteData<Data, PageParam>, HyperQueryKey, PageParam>,
  "queryKey" | "queryFn" | "suspense"
> & {
  readonly queryKey: TaggedQueryKey<InfiniteData<Data, PageParam>, Err>
  readonly initialPageParam: PageParam
  readonly getNextPageParam: (
    lastPage: Data,
    allPages: Array<Data>,
    lastPageParam: PageParam,
    allPageParams: Array<PageParam>,
  ) => PageParam | undefined | null
  readonly getPreviousPageParam?: (
    firstPage: Data,
    allPages: Array<Data>,
    firstPageParam: PageParam,
    allPageParams: Array<PageParam>,
  ) => PageParam | undefined | null
  readonly maxPages?: number
  readonly queryFn: Exclude<
    QueryObserverOptions<
      Data,
      Err,
      TData,
      InfiniteData<Data, PageParam>,
      HyperQueryKey,
      PageParam
    >["queryFn"],
    SkipToken | undefined
  >
}

/** Options accepted by `hyper.stream()` (built on `experimental_streamedQuery`). */
export interface HyperStreamExtraOptions<TEvent, TAccum, Err> extends Omit<
  QueryObserverOptions<TAccum, Err, TAccum, TAccum, HyperQueryKey>,
  "queryKey" | "queryFn" | "suspense"
> {
  /** How TanStack Query handles stream refetches. Default: `"reset"`. */
  readonly refetchMode?: "append" | "reset" | "replace"
  /**
   * Maximum chunks retained when using the default array accumulator so long-lived
   * SSE streams stay memory-bounded. Pass `0` or `Infinity` for unbounded.
   * Default: `100`.
   */
  readonly maxChunks?: number
  /** Custom reducer folding each streamed event into the cached value. */
  readonly reducer?: (acc: TAccum, chunk: TEvent) => TAccum
  /** Initial cached value before the first chunk arrives. */
  readonly initialValue?: TAccum
}

/** A single invalidation target accepted by `hyper.mutation(..., { invalidate })`. */
export type InvalidateTarget<Routes extends RouteMap> =
  GetPaths<Routes> | HyperQueryKey | QueryFilters

/** Static or dynamic invalidation targets run automatically via `context.client.invalidateQueries`. */
export type HyperInvalidateOption<Routes extends RouteMap, Data, Variables> =
  | InvalidateTarget<Routes>
  | readonly InvalidateTarget<Routes>[]
  | ((
      data: Data,
      variables: Variables,
    ) => InvalidateTarget<Routes> | readonly InvalidateTarget<Routes>[])

/** Extra options accepted by `hyper.mutation()`. */
export type HyperMutationExtraOptions<
  Routes extends RouteMap,
  Data,
  Err,
  Variables,
  TOnMutateResult = unknown,
> = Omit<MutationOptions<Data, Err, Variables, TOnMutateResult>, "mutationKey" | "mutationFn"> & {
  /**
   * Queries to invalidate automatically after a successful mutation via TanStack Query's
   * `context.client.invalidateQueries`. Accepts typed GET paths (`"/api/todos"`),
   * `hyper.queryKey(...)`, `hyper.queryFilter(...)`, or `(data, variables) => [...]`.
   */
  readonly invalidate?: HyperInvalidateOption<Routes, Data, Variables>
}

/** Return type of `hyper.mutation()` compatible with `useMutation` / `MutationObserver`. */
export type HyperMutationOptionsResult<
  Data,
  Err,
  Variables,
  TOnMutateResult = unknown,
> = WithRequired<
  MutationOptions<Data, Err, Variables, TOnMutateResult>,
  "mutationKey" | "mutationFn"
>

/** Extract the resolved data type from a `hyper.query()` / `hyper.mutation()` / `DataTag` descriptor. */
export type InferQueryData<D> = D extends {
  readonly queryKey: DataTag<QueryKey, infer Data, unknown>
}
  ? Data
  : D extends { readonly mutationFn: (...args: never[]) => Promise<infer Data> }
    ? Data
    : never

/** Extract the typed error union (including `.throws()` statuses) from a descriptor. */
export type InferQueryError<D> = D extends {
  readonly queryKey: DataTag<QueryKey, unknown, infer Err>
}
  ? Err
  : D extends { readonly onError?: (error: infer Err, ...args: never[]) => unknown }
    ? Err
    : HyperRpcError

/** Configuration options for `createHyperQuery<App>(options?)`. */
export interface CreateHyperQueryOptions {
  /** Base URL for HTTP requests. Defaults to `""` (same-origin, ideal for Bun `.page()` apps). */
  readonly baseUrl?: string
  /** Static headers or dynamic header provider run before each request. */
  readonly headers?: FetchTransportConfig["headers"]
  /** Custom `fetch` implementation (e.g. in-process `app.fetch` for SSR or tests). */
  readonly fetch?: FetchLike
  /** Pre-built `@hyper/client` transport (overrides `baseUrl`, `headers`, and `fetch`). */
  readonly transport?: Transport
  /** Leading tuple element on every generated `queryKey` and `mutationKey`. Default: `"hyper"`. */
  readonly keyPrefix?: string
}

/**
 * Route-typed TanStack Query v5 client for a Hyper `App`.
 * Works with React (`useQuery`, `useSuspenseQuery`, `useInfiniteQuery`, `useMutation`),
 * Vue, Solid, Svelte, Angular, React Native, and vanilla `QueryClient`.
 */
export interface HyperQueryClient<App, Routes extends RouteMap = ExtractAppRoutes<App>> {
  /** Underlying typed `@hyper/client` RPC proxy (with `resultTypes: true`) for direct calls & WebSockets. */
  readonly client: RpcClient<App, true>

  /** Build TanStack `queryOptions` for a `GET` route with merged route input + query options and `skipToken` support. */
  readonly query: {
    <P extends GetPaths<Routes>, TData = RouteDataOf<RouteDefOf<Routes, P, "GET">>>(
      path: P,
      ...args: HasRequiredKeys<RouteInputOf<RouteDefOf<Routes, P, "GET">, "GET">> extends true
        ? [
            options: RouteInputOf<RouteDefOf<Routes, P, "GET">, "GET"> &
              HyperQueryExtraOptions<
                RouteDataOf<RouteDefOf<Routes, P, "GET">>,
                RouteErrorOf<RouteDefOf<Routes, P, "GET">>,
                TData
              >,
          ]
        : [
            options?: RouteInputOf<RouteDefOf<Routes, P, "GET">, "GET"> &
              HyperQueryExtraOptions<
                RouteDataOf<RouteDefOf<Routes, P, "GET">>,
                RouteErrorOf<RouteDefOf<Routes, P, "GET">>,
                TData
              >,
          ]
    ): HyperQueryOptionsResult<
      RouteDataOf<RouteDefOf<Routes, P, "GET">>,
      RouteErrorOf<RouteDefOf<Routes, P, "GET">>,
      TData
    >
    <P extends GetPaths<Routes>, TData = RouteDataOf<RouteDefOf<Routes, P, "GET">>>(
      path: P,
      options:
        | SkipToken
        | (RouteInputOf<RouteDefOf<Routes, P, "GET">, "GET"> &
            HyperQueryExtraOptions<
              RouteDataOf<RouteDefOf<Routes, P, "GET">>,
              RouteErrorOf<RouteDefOf<Routes, P, "GET">>,
              TData
            >),
    ): HyperSkippableQueryOptionsResult<
      RouteDataOf<RouteDefOf<Routes, P, "GET">>,
      RouteErrorOf<RouteDefOf<Routes, P, "GET">>,
      TData
    >
  }

  /** Build TanStack `infiniteQueryOptions` for a paginated `GET` route. */
  readonly infiniteQuery: <
    P extends GetPaths<Routes>,
    PageParam,
    TData = InfiniteData<RouteDataOf<RouteDefOf<Routes, P, "GET">>, PageParam>,
  >(
    path: P,
    options: HyperInfiniteQueryOptions<
      RouteInputOf<RouteDefOf<Routes, P, "GET">, "GET">,
      RouteKeyInputOf<RouteDefOf<Routes, P, "GET">>,
      RouteDataOf<RouteDefOf<Routes, P, "GET">>,
      RouteErrorOf<RouteDefOf<Routes, P, "GET">>,
      PageParam,
      TData
    >,
  ) => HyperInfiniteQueryResult<
    RouteDataOf<RouteDefOf<Routes, P, "GET">>,
    RouteErrorOf<RouteDefOf<Routes, P, "GET">>,
    PageParam,
    TData
  >

  /** Build TanStack `experimental_streamedQuery` options for an SSE `GET` route (memory-bounded by default). */
  readonly stream: {
    <P extends SseGetPaths<Routes>, TAccum = RouteStreamEventOf<RouteDefOf<Routes, P, "GET">>[]>(
      path: P,
      ...args: HasRequiredKeys<RouteInputOf<RouteDefOf<Routes, P, "GET">, "GET">> extends true
        ? [
            options: RouteInputOf<RouteDefOf<Routes, P, "GET">, "GET"> &
              HyperStreamExtraOptions<
                RouteStreamEventOf<RouteDefOf<Routes, P, "GET">>,
                TAccum,
                RouteErrorOf<RouteDefOf<Routes, P, "GET">>
              >,
          ]
        : [
            options?: RouteInputOf<RouteDefOf<Routes, P, "GET">, "GET"> &
              HyperStreamExtraOptions<
                RouteStreamEventOf<RouteDefOf<Routes, P, "GET">>,
                TAccum,
                RouteErrorOf<RouteDefOf<Routes, P, "GET">>
              >,
          ]
    ): HyperQueryOptionsResult<TAccum, RouteErrorOf<RouteDefOf<Routes, P, "GET">>, TAccum>
    <P extends SseGetPaths<Routes>, TAccum = RouteStreamEventOf<RouteDefOf<Routes, P, "GET">>[]>(
      path: P,
      options:
        | SkipToken
        | (RouteInputOf<RouteDefOf<Routes, P, "GET">, "GET"> &
            HyperStreamExtraOptions<
              RouteStreamEventOf<RouteDefOf<Routes, P, "GET">>,
              TAccum,
              RouteErrorOf<RouteDefOf<Routes, P, "GET">>
            >),
    ): HyperSkippableQueryOptionsResult<TAccum, RouteErrorOf<RouteDefOf<Routes, P, "GET">>, TAccum>
  }

  /** Build TanStack `mutationOptions` for a `POST`/`PUT`/`PATCH`/`DELETE` route with optional declarative `invalidate`. */
  readonly mutation: <
    M extends MutationMethods<Routes>,
    P extends PathsForMethod<Routes, M>,
    TOnMutateResult = unknown,
  >(
    method: M,
    path: P,
    options?: HyperMutationExtraOptions<
      Routes,
      RouteDataOf<RouteDefOf<Routes, P, M>>,
      RouteErrorOf<RouteDefOf<Routes, P, M>>,
      HasRequiredKeys<RouteInputOf<RouteDefOf<Routes, P, M>, M>> extends true
        ? RouteInputOf<RouteDefOf<Routes, P, M>, M>
        : RouteInputOf<RouteDefOf<Routes, P, M>, M> | void,
      TOnMutateResult
    >,
  ) => HyperMutationOptionsResult<
    RouteDataOf<RouteDefOf<Routes, P, M>>,
    RouteErrorOf<RouteDefOf<Routes, P, M>>,
    HasRequiredKeys<RouteInputOf<RouteDefOf<Routes, P, M>, M>> extends true
      ? RouteInputOf<RouteDefOf<Routes, P, M>, M>
      : RouteInputOf<RouteDefOf<Routes, P, M>, M> | void,
    TOnMutateResult
  >

  /** Build a `DataTag`-branded `queryKey` for typed `queryClient.getQueryData` / `setQueryData` or prefix invalidation. */
  readonly queryKey: <P extends GetPaths<Routes>>(
    path: P,
    input?: Partial<RouteKeyInputOf<RouteDefOf<Routes, P, "GET">>>,
  ) => TaggedQueryKey<
    RouteDataOf<RouteDefOf<Routes, P, "GET">>,
    RouteErrorOf<RouteDefOf<Routes, P, "GET">>
  >

  /** Build a `QueryFilters` object (`{ queryKey, ...filters }`) for `queryClient.invalidateQueries` / `cancelQueries`. */
  readonly queryFilter: <P extends GetPaths<Routes>>(
    path: P,
    input?: Partial<RouteKeyInputOf<RouteDefOf<Routes, P, "GET">>>,
    filters?: Omit<QueryFilters, "queryKey">,
  ) => QueryFilters

  /** Build the `mutationKey` tuple for a mutation route. */
  readonly mutationKey: <M extends MutationMethods<Routes>, P extends PathsForMethod<Routes, M>>(
    method: M,
    path: P,
  ) => HyperQueryKey
}
