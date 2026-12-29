/**
 * Compile-time route table types for `Hyper<Ctx, Routes, Prefix>`.
 */

import type { SseEvent, SseResponse, TypedResponse } from "../http/response.ts"
import type { StandardSchemaV1 } from "../schema/standard.ts"
import type { HttpMethod, Route } from "../types.ts"
import type { PathParams } from "./path-params.ts"

/** Detect non-literal `string` or wide numeric/bigint/intrinsic-string primitive types. */
type IsWideAtom<S extends string> = string extends S
  ? true
  : `${number}` extends S
    ? true
    : `${bigint}` extends S
      ? true
      : Uppercase<string> extends S
        ? true
        : Lowercase<string> extends S
          ? true
          : false

/** Recursively detect wide template-literal holes (`${string}`, `${number}`, `${bigint}`) anywhere in `S`. */
type HasWideHoleCheck<S extends string> =
  IsWideAtom<S> extends true
    ? true
    : S extends `${infer Head}${infer Tail}`
      ? IsWideAtom<Head> extends true
        ? true
        : HasWideHoleCheck<Tail>
      : false

/** True if `S` (or any union member of `S`) contains a wide hole. */
type HasWideHole<S extends string> = true extends HasWideHoleCheck<S> ? true : false

/** Strip trailing slashes (except root) and ensure a leading slash, matching `normalizePrefix()`. */
export type NormalizePrefix<P extends string> =
  HasWideHole<P> extends true
    ? string
    : P extends "" | "/"
      ? ""
      : P extends `${infer Rest}/`
        ? NormalizePrefix<Rest>
        : P extends `/${string}`
          ? P
          : `/${P}`

type NormalizeRestPath<P extends string> =
  HasWideHole<P> extends true
    ? string
    : P extends "" | "/"
      ? ""
      : P extends `/${string}`
        ? P
        : `/${P}`

/** Compile-time twin of `joinPaths(prefix, rest)`. Returns `string` if either side is non-literal. */
export type JoinPath<Prefix extends string, Rest extends string> =
  HasWideHole<Prefix> extends true
    ? string
    : HasWideHole<Rest> extends true
      ? string
      : NormalizePrefix<Prefix> extends infer P extends string
        ? NormalizeRestPath<Rest> extends infer R extends string
          ? P extends ""
            ? R extends ""
              ? "/"
              : R
            : R extends ""
              ? P
              : `${P}${R}`
          : never
        : never

/** Extract the input type of a Standard Schema (falling back to output when input is `unknown`). */
export type InferSchemaInput<S, Fallback> =
  S extends StandardSchemaV1<infer I, infer O> ? (unknown extends I ? O : I) : Fallback

/** Per-method route contract recorded in `Hyper<Ctx, Routes>` (compile-time only). */
export interface RouteDef<
  Params = unknown,
  Query = unknown,
  Body = unknown,
  HeadersT = unknown,
  Output = unknown,
> {
  readonly params: Params
  readonly query: Query
  readonly body: Body
  readonly headers: HeadersT
  readonly output: Output
}

/** WebSocket route contract recorded under `RouteMethodMap["WS"]` (compile-time only). */
export interface WsRouteDef<
  Params = unknown,
  Query = unknown,
  HeadersT = unknown,
  ClientMsg = unknown,
  ServerMsg = unknown,
> {
  readonly params: Params
  readonly query: Query
  readonly headers: HeadersT
  readonly message: ClientMsg
  readonly response: ServerMsg
}

type RouteMethodMap = {
  readonly [method in HttpMethod]?: RouteDef
} & {
  readonly WS?: WsRouteDef
}

/** Flat map from full route path to HTTP/WS method definitions (`O(1)` type merge per new path). */
export type RouteMap = {
  readonly [path: string]: RouteMethodMap
}

/**
 * Merge one route definition into a flat `RouteMap`.
 * Uses O(1) intersection for new paths and clean method replacement (`Omit`) on duplicate paths.
 */
export type MergeRoute<
  Routes extends RouteMap,
  FullPath extends string,
  M extends HttpMethod,
  Def extends RouteDef,
> =
  HasWideHole<FullPath> extends true
    ? Routes
    : FullPath extends keyof Routes
      ? {
          readonly [P in keyof Routes]: P extends FullPath
            ? Omit<Routes[P], M> & { readonly [K in M]: Def }
            : Routes[P]
        }
      : Routes & { readonly [P in FullPath]: { readonly [K in M]: Def } }

type MergeWsRouteRaw<Routes extends RouteMap, FullPath extends string, Def extends WsRouteDef> =
  HasWideHole<FullPath> extends true
    ? Routes
    : FullPath extends keyof Routes
      ? {
          readonly [P in keyof Routes]: P extends FullPath
            ? Omit<Routes[P], "WS"> & { readonly WS: Def }
            : Routes[P]
        }
      : Routes & { readonly [P in FullPath]: { readonly WS: Def } }

/** Merge one route definition across all HTTP methods (`.all()`) into a flat `RouteMap`. */
type AllHttpMethodMap<Def extends RouteDef> = {
  readonly [K in HttpMethod]: Def
}

type MergeAllRoutesRaw<Routes extends RouteMap, FullPath extends string, Def extends RouteDef> =
  HasWideHole<FullPath> extends true
    ? Routes
    : FullPath extends keyof Routes
      ? {
          readonly [P in keyof Routes]: P extends FullPath
            ? Omit<Routes[P], HttpMethod> & AllHttpMethodMap<Def>
            : Routes[P]
        }
      : Routes & { readonly [P in FullPath]: AllHttpMethodMap<Def> }

export type MergeAllRoutes<Routes extends RouteMap, FullPath extends string, Def extends RouteDef> =
  MergeAllRoutesRaw<Routes, FullPath, Def> extends infer R extends RouteMap ? R : RouteMap

/** Merge one WebSocket route definition (`WS`) into a flat `RouteMap`. */
export type MergeWsRoute<Routes extends RouteMap, FullPath extends string, Def extends WsRouteDef> =
  MergeWsRouteRaw<Routes, FullPath, Def> extends infer R extends RouteMap ? R : RouteMap

type MergeMethodMaps<A extends RouteMethodMap, B extends RouteMethodMap> = Omit<
  A,
  keyof B & (HttpMethod | "WS")
> &
  B

type MergeRouteMapsRaw<Base extends RouteMap, Added extends RouteMap> = [keyof Added] extends [
  never,
]
  ? Base
  : [keyof Base & keyof Added] extends [never]
    ? Base & Added
    : {
        readonly [P in (keyof Base | keyof Added) & string]: P extends keyof Base & keyof Added
          ? MergeMethodMaps<Base[P], Added[P]>
          : P extends keyof Added
            ? Added[P]
            : P extends keyof Base
              ? Base[P]
              : never
      }

/**
 * Merge two `RouteMap`s with last-wins semantics per `(path, method)`.
 * Fast-paths to O(1) intersection when paths are disjoint.
 */
export type MergeRouteMaps<Base extends RouteMap, Added extends RouteMap> =
  MergeRouteMapsRaw<Base, Added> extends infer R extends RouteMap ? R : RouteMap

/** Re-key every path in a mounted sub-app's `RouteMap` under `Prefix`. */
export type PrefixRoutes<P extends string, R extends RouteMap> =
  HasWideHole<P> extends true
    ? {}
    : NormalizePrefix<P> extends ""
      ? R
      : {
          readonly [K in keyof R as K extends string ? JoinPath<P, K> : never]: R[K]
        }

type KeysOfUnion<U> = U extends unknown ? keyof U : never

type ValueForPath<U, P extends string> = U extends Record<P, infer M> ? M : never

type DefForMethod<MUnion, M extends HttpMethod> =
  MUnion extends Record<M, infer D extends RouteDef> ? D : never

type CombineDefs<D extends RouteDef> = RouteDef<
  D["params"],
  D["query"],
  D["body"],
  D["headers"],
  D["output"]
>

type GroupRouteMaps<U> = {
  readonly [P in KeysOfUnion<U> & string]: {
    readonly [M in KeysOfUnion<ValueForPath<U, P>> & HttpMethod]: CombineDefs<
      DefForMethod<ValueForPath<U, P>, M>
    >
  }
}

type RouteMetaCarrier<
  M extends HttpMethod = HttpMethod,
  P = unknown,
  Q = unknown,
  B = unknown,
  H = unknown,
  O = unknown,
  Path extends string = string,
> = {
  readonly __hyperRoute?: {
    readonly method: M
    readonly path: Path
    readonly params: P
    readonly query: Q
    readonly body: B
    readonly headers: H
    readonly output: O
  }
}

/** Extract a `RouteMap` entry from a single `TypedRoute`. */
export type RoutesFromTypedRoute<R, Prefix extends string = ""> =
  R extends RouteMetaCarrier<infer M, infer P, infer Q, infer B, infer H, infer O, infer Path>
    ? HasWideHole<JoinPath<Prefix, Path>> extends true
      ? {}
      : {
          readonly [K in JoinPath<Prefix, Path>]: {
            readonly [Method in M]: RouteDef<P, Q, B, H, Awaited<O>>
          }
        }
    : {}

/** Extract a combined `RouteMap` from a tuple/array of `TypedRoute`s (never collapses duplicates to `never`). */
export type RoutesFromRouteArray<
  Arr extends readonly Route[],
  Prefix extends string = "",
  Acc extends RouteMap = {},
> = Arr extends readonly [infer First extends Route, ...infer Rest extends readonly Route[]]
  ? RoutesFromRouteArray<Rest, Prefix, MergeRouteMaps<Acc, RoutesFromTypedRoute<First, Prefix>>>
  : Arr extends readonly []
    ? Acc
    : [RoutesFromTypedRoute<Arr[number], Prefix>] extends [never]
      ? Acc
      : MergeRouteMaps<Acc, GroupRouteMaps<RoutesFromTypedRoute<Arr[number], Prefix>>>

type CollectPlainRouterRoutes<T, Prefix extends string> = T extends Route
  ? RoutesFromTypedRoute<T, Prefix>
  : T extends Record<string, unknown>
    ? { [K in keyof T]: CollectPlainRouterRoutes<T[K], Prefix> }[keyof T]
    : never

/** Extract a combined `RouteMap` from a nested plain-object router tree (never collapses duplicates to `never`). */
export type RoutesFromPlainRouter<T, Prefix extends string = ""> = [
  CollectPlainRouterRoutes<T, Prefix>,
] extends [never]
  ? {}
  : GroupRouteMaps<CollectPlainRouterRoutes<T, Prefix>>

/** Compute the raw input params type for a `Hyper.<verb>(path, opts, handler)` route. */
export type RouteParamsInput<Path extends string, Opts> = Opts extends { readonly params: infer P }
  ? InferSchemaInput<P, PathParams<Path>>
  : PathParams<Path>

/** Compute a raw input field (`query` / `body` / `headers`) from `RouteOpts`. */
export type RouteFieldInput<Opts, Key extends "query" | "body" | "headers"> = Opts extends {
  readonly [K in Key]: infer S
}
  ? InferSchemaInput<S, unknown>
  : unknown

/** Expand a `.responses({ [status]: Schema })` map into a union of `TypedResponse<S, O>`. */
export type ResponsesOutput<R> =
  R extends Record<number, StandardSchemaV1>
    ? number extends keyof R
      ? never
      : {
          [S in keyof R & number]: R[S] extends StandardSchemaV1<infer _I, infer O>
            ? TypedResponse<S, O>
            : never
        }[keyof R & number]
    : never

type HasSuccessTypedResponse<U> = [
  U extends TypedResponse<infer S, unknown>
    ? `${S}` extends `${4 | 5}${number}`
      ? never
      : S
    : never,
] extends [never]
  ? false
  : true

type StripGenericResponse<T> =
  T extends SseResponse<SseEvent<unknown>, "text" | "json">
    ? T
    : T extends unknown
      ? "__hyper" extends keyof T
        ? T
        : Response extends T
          ? never
          : T
      : never

/** Extract compile-time `TypedResponse` errors attached to a `TypedMiddleware` (or `never`). */
export type MiddlewareErrors<M> = M extends { readonly __hyperErrors?: infer E }
  ? unknown extends E
    ? never
    : Exclude<E, undefined>
  : never

/** Extract compile-time errors from a tuple/array of route or guard middleware. */
export type MiddlewareListErrors<U> = U extends readonly (infer M)[] ? MiddlewareErrors<M> : never

/** Extract declared `.throws(...)` responses and `use` middleware errors from `RouteOpts`. */
export type RouteOptsErrors<Opts> =
  | (Opts extends { readonly throws: infer T } ? ResponsesOutput<T> : never)
  | (Opts extends { readonly use: infer U } ? MiddlewareListErrors<U> : never)

/** Extract compile-time `ctx` additions attached to a `TypedMiddleware` (or `never`). */
export type MiddlewareCtx<M> = M extends { readonly __hyperCtx?: infer A }
  ? unknown extends A
    ? never
    : Exclude<A, undefined>
  : never

type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never

/** Combine compile-time `ctx` additions from a tuple/array of middleware into an intersection. */
export type MiddlewareListCtx<U> = U extends readonly (infer M)[]
  ? [MiddlewareCtx<M>] extends [never]
    ? never
    : UnionToIntersection<MiddlewareCtx<M>>
  : never

/** Extract compile-time `ctx` additions declared via `opts.use` on a route or guard. */
export type RouteOptsCtx<Opts> = Opts extends { readonly use: infer U }
  ? MiddlewareListCtx<U>
  : never

/**
 * Merge guaranteed middleware `ctx` additions onto `Base`, narrowing any previously
 * optional augmented keys (`O(1)` no-op when `Added` is `never`).
 */
export type MergeCtx<Base extends object, Added> = [Added] extends [never]
  ? Base
  : unknown extends Added
    ? Base
    : Omit<Base, keyof Added> & Added

/**
 * Accumulate middleware-provided `ctx` across chained `.use(mw)` calls starting from `never`.
 */
export type MergeMwCtx<Base, Added> = [Added] extends [never]
  ? Base
  : [Base] extends [never]
    ? Added
    : Base extends object
      ? Added extends object
        ? Omit<Base, keyof Added> & Added
        : Base
      : Added

/** Merge two numeric status-to-schema response maps, preserving literal status keys. */
export type MergeRespMaps<
  Prev,
  Next extends Record<number, StandardSchemaV1>,
> = number extends keyof Next
  ? Prev
  : Prev extends Record<number, StandardSchemaV1>
    ? number extends keyof Prev
      ? Next
      : Omit<Prev, keyof Next> & Next
    : Next

type AttachErrorsToRouteMapRaw<M extends RouteMap, Errs> = [Errs] extends [never]
  ? M
  : {
      readonly [K in keyof M]: {
        readonly [Method in keyof M[K]]: Method extends HttpMethod
          ? NonNullable<M[K][Method]> extends RouteDef<infer P, infer Q, infer B, infer H, infer O>
            ? RouteDef<P, Q, B, H, O | Errs>
            : never
          : M[K][Method]
      }
    }

/** Union `Errs` into every HTTP method's `output` in `M` (O(1) no-op when `Errs` is `never`). */
export type AttachErrorsToRouteMap<M extends RouteMap, Errs> =
  AttachErrorsToRouteMapRaw<M, Errs> extends infer R extends RouteMap ? R : RouteMap

/** Combine a handler's return type with declared `.responses(...)` and error outputs. */
export type ResolveRouteOutput<Out, RespMap, ExtraErrs = never> =
  | ([ResponsesOutput<RespMap>] extends [never]
      ? Awaited<Out>
      : HasSuccessTypedResponse<ResponsesOutput<RespMap>> extends true
        ? [StripGenericResponse<Awaited<Out>>] extends [never]
          ? ResponsesOutput<RespMap>
          : StripGenericResponse<Awaited<Out>> | ResponsesOutput<RespMap>
        : Awaited<Out> | ResponsesOutput<RespMap>)
  | ExtraErrs
