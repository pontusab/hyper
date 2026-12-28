/**
 * Zero-codegen RPC Proxy client (`createRpcClient<typeof app>(transport)`).
 *
 * Uses type-only `import type { App }` from the server — zero server code is imported
 * or bundled into the client. Plain HTTP verbs (`.get`, `.post`, `.put`, `.patch`,
 * `.delete`, `.head`, `.options`) and WebSocket `.subscribe()` sit directly on path
 * segments, with parameterized segments invoked as functions:
 * `api.users({ id: "42" }).posts({ postId: "7" }).get()`.
 */

import type { HttpMethod, RouteDef, RouteMap, WsRouteDef } from "@hyper/core"
import {
  type BodyPart,
  type ClientOptions,
  type FieldPart,
  type HasDeclaredErrors,
  type HasRequiredKeys,
  type HasSseOutput,
  type IsUnknown,
  type Simplify,
  type StatusResult,
  type TransportCallOptions,
  type UnwrapClientOutput,
  encodePathSegment,
  encodeQuery,
  encodeWildcardPath,
  hasUnsafeSegment,
  sendTransportCall,
} from "./client.ts"
import type { Result, Transport } from "./types.ts"
import { RpcWebSocket, type RpcWebSocketOptions } from "./ws.ts"

export type ExtractAppRoutes<App> = App extends {
  readonly __hyperRoutes?: infer R extends RouteMap
}
  ? R
  : never

type StripLeadingSlash<S extends string> = S extends `/${infer Rest}` ? Rest : S

type VerbSegment = Lowercase<HttpMethod>

type IgnoredSegment =
  | "then"
  | "catch"
  | "finally"
  | "toJSON"
  | "toString"
  | "valueOf"
  | "constructor"
  | "prototype"
  | "__proto__"

type VerbReservedChild = "method" | "path" | ":body" | ":maxEventBytes"
type SubscribeReservedChild =
  "method" | "path" | ":protocols" | ":maxQueueSize" | ":WebSocket" | ":decode"

type HasUnrepresentablePath<S extends string, Prev extends string = ""> = S extends ""
  ? false
  : S extends `${infer Head}/${infer Tail}`
    ? Head extends IgnoredSegment
      ? true
      : Prev extends VerbSegment
        ? Head extends VerbReservedChild
          ? true
          : HasUnrepresentablePath<Tail, Head>
        : Prev extends "subscribe"
          ? Head extends SubscribeReservedChild
            ? true
            : HasUnrepresentablePath<Tail, Head>
          : HasUnrepresentablePath<Tail, Head>
    : S extends IgnoredSegment
      ? true
      : Prev extends VerbSegment
        ? S extends VerbReservedChild
          ? true
          : false
        : Prev extends "subscribe"
          ? S extends SubscribeReservedChild
            ? true
            : false
          : false

// Non-root trailing-slash paths (e.g. "/users/") and Proxy-reserved collisions
// (e.g. "/post/method", "/post/path", "/post/:body", or JS protocol props like "then")
// are omitted rather than compiling into calls that would 404 or throw at runtime.
type NormalizeKey<S extends string> = S extends "/"
  ? ""
  : S extends `${string}/`
    ? never
    : StripLeadingSlash<S> extends infer Key extends string
      ? HasUnrepresentablePath<Key> extends true
        ? never
        : Key
      : never

type NormalizeRouteMap<R extends RouteMap> = {
  readonly [K in keyof R as K extends string ? NormalizeKey<K> : never]: R[K]
}

type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never

type RpcCallInput<M extends HttpMethod, C extends RouteDef> = Simplify<
  FieldPart<"query", C["query"], Record<string, unknown>> &
    BodyPart<M, C["body"]> &
    FieldPart<"headers", C["headers"], Record<string, string>> & {
      readonly signal?: AbortSignal
    } & (HasSseOutput<C["output"]> extends true ? { readonly maxEventBytes?: number } : {})
>

export type RpcLeaf<M extends HttpMethod, C extends RouteDef, ResultMode extends boolean = false> =
  IsUnknown<UnwrapClientOutput<C["output"]>> extends true
    ? ResultMode extends true
      ? HasDeclaredErrors<C["output"]> extends true
        ? {
            (
              ...args: HasRequiredKeys<RpcCallInput<M, C>> extends true
                ? [input: RpcCallInput<M, C>]
                : [input?: RpcCallInput<M, C>]
            ): Promise<StatusResult<C["output"]>>
            readonly method: M
            readonly path: string
          }
        : {
            <T = unknown>(
              ...args: HasRequiredKeys<RpcCallInput<M, C>> extends true
                ? [input: RpcCallInput<M, C>]
                : [input?: RpcCallInput<M, C>]
            ): Promise<Result<T>>
            readonly method: M
            readonly path: string
          }
      : {
          <T = unknown>(
            ...args: HasRequiredKeys<RpcCallInput<M, C>> extends true
              ? [input: RpcCallInput<M, C>]
              : [input?: RpcCallInput<M, C>]
          ): Promise<T>
          readonly method: M
          readonly path: string
        }
    : {
        (
          ...args: HasRequiredKeys<RpcCallInput<M, C>> extends true
            ? [input: RpcCallInput<M, C>]
            : [input?: RpcCallInput<M, C>]
        ): Promise<
          ResultMode extends true ? StatusResult<C["output"]> : UnwrapClientOutput<C["output"]>
        >
        readonly method: M
        readonly path: string
      }

type WsSubscribeInput<W extends WsRouteDef> = Simplify<
  FieldPart<"query", W["query"], Record<string, unknown>> & RpcWebSocketOptions<W["response"]>
>

/** Typed WebSocket `.subscribe(opts?)` leaf on an RPC node. */
export type RpcWsLeaf<W extends WsRouteDef> = {
  (
    ...args: HasRequiredKeys<WsSubscribeInput<W>> extends true
      ? [input: WsSubscribeInput<W>]
      : [input?: WsSubscribeInput<W>]
  ): RpcWebSocket<W["message"], W["response"]>
  readonly method: "WS"
  readonly path: string
}

type VerbMethodsOf<Entry, ResultMode extends boolean> = {
  readonly [M in keyof Entry & HttpMethod as Lowercase<M>]: Entry[M] extends RouteDef
    ? RpcLeaf<M, Entry[M], ResultMode>
    : never
}

type WsMethodOf<Entry> = Entry extends { readonly WS: infer W extends WsRouteDef }
  ? { readonly subscribe: RpcWsLeaf<W> }
  : unknown

type StaticHead<K extends string> = K extends ""
  ? never
  : K extends `${infer Head}/${string}`
    ? Head extends `:${string}` | "*"
      ? never
      : Head
    : K extends `:${string}` | "*"
      ? never
      : K

type ParamHead<K extends string> = K extends ""
  ? never
  : K extends `${infer Head}/${string}`
    ? Head extends `:${string}` | "*"
      ? Head
      : never
    : K extends `:${string}` | "*"
      ? K
      : never

type ParamName<Head extends string> = Head extends `:${infer Name}` ? Name : Head

type SubMap<M, Head extends string> = {
  readonly [
    K in keyof M as K extends Head ? "" : K extends `${Head}/${infer Tail}` ? Tail : never
  ]: M[K]
}

type ExtractParamValues<Sub, Name extends string> = {
  [K in keyof Sub]: Sub[K] extends Record<string, unknown>
    ? {
        [M in keyof Sub[K]]: Sub[K][M] extends RouteDef<infer P, unknown, unknown, unknown, unknown>
          ? Name extends keyof P
            ? P[Name]
            : never
          : Sub[K][M] extends WsRouteDef<infer P, unknown, unknown, unknown, unknown>
            ? Name extends keyof P
              ? P[Name]
              : never
            : never
      }[keyof Sub[K]]
    : never
}[keyof Sub]

type ParamArgValue<Sub, Name extends string> = [ExtractParamValues<Sub, Name>] extends [never]
  ? string | number
  : unknown extends ExtractParamValues<Sub, Name>
    ? string | number
    : string extends ExtractParamValues<Sub, Name>
      ? string | number
      : ExtractParamValues<Sub, Name>

type StaticChildren<M, ResultMode extends boolean> = {
  readonly [Seg in StaticHead<keyof M & string>]: RpcNode<SubMap<M, Seg>, ResultMode>
}

type ParamCallers<M, ResultMode extends boolean> = [ParamHead<keyof M & string>] extends [never]
  ? unknown
  : UnionToIntersection<
      ParamHead<keyof M & string> extends infer Head
        ? Head extends string
          ? (params: {
              readonly [K in ParamName<Head>]: ParamArgValue<SubMap<M, Head>, ParamName<Head>>
            }) => RpcNode<SubMap<M, Head>, ResultMode>
          : never
        : never
    >

type DirectVerbs<M, ResultMode extends boolean> = "" extends keyof M
  ? VerbMethodsOf<M[""], ResultMode> & WsMethodOf<M[""]>
  : unknown

type RpcNode<M, ResultMode extends boolean> = StaticChildren<M, ResultMode> &
  DirectVerbs<M, ResultMode> &
  ParamCallers<M, ResultMode>

/** Full typed RPC client derived solely from `typeof app`. */
export type RpcClient<App, ResultMode extends boolean = false> = [ExtractAppRoutes<App>] extends [
  never,
]
  ? never
  : RpcNode<NormalizeRouteMap<ExtractAppRoutes<App>>, ResultMode>

const VERB_MAP: Readonly<Record<string, HttpMethod>> = {
  get: "GET",
  post: "POST",
  put: "PUT",
  patch: "PATCH",
  delete: "DELETE",
  head: "HEAD",
  options: "OPTIONS",
}

let ignoredPropsSet: ReadonlySet<string> | undefined
function getIgnoredProps(): ReadonlySet<string> {
  return (ignoredPropsSet ??= new Set([
    "then",
    "catch",
    "finally",
    "toJSON",
    "toString",
    "valueOf",
    "constructor",
    "prototype",
    "__proto__",
  ]))
}

function buildPath(segments: readonly string[]): string {
  return segments.length === 0 ? "/" : `/${segments.join("/")}`
}

function encodeStaticSegment(prop: string): string {
  if (hasUnsafeSegment(prop)) {
    throw new Error(`createRpcClient: invalid path segment "${prop}"`)
  }
  return encodeURIComponent(prop)
}

/**
 * Distinguish a dynamic path-param invocation on a verb/subscribe-named static segment
 * (e.g. `api.post({ id: "42" }).get()` -> `GET /post/42` or `api.subscribe({ id: "42" }).get()`)
 * from a verb or WebSocket `.subscribe()` call.
 */
function extractVerbParamCall(arg: unknown, isWs: boolean): readonly [string, unknown] | null {
  if (typeof arg !== "object" || arg === null || Array.isArray(arg)) return null
  const entries = Object.entries(arg)
  if (entries.length !== 1) return null
  const [key, value] = entries[0]!
  if (isWs) {
    if (key === "protocols" || key === "maxQueueSize" || key === "WebSocket" || key === "decode") {
      return null
    }
    if (key === "query" || key === "signal") {
      return typeof value === "string" || typeof value === "number" ? [key, value] : null
    }
    return [key, value]
  }
  if (key === "body" || key === "maxEventBytes") return null
  if (key === "query" || key === "headers" || key === "signal") {
    return typeof value === "string" || typeof value === "number" ? [key, value] : null
  }
  return [key, value]
}

interface WsCallOptions extends RpcWebSocketOptions<unknown> {
  readonly query?: Record<string, unknown>
}

function openRpcWebSocket(
  transport: Transport,
  path: string,
  opts: WsCallOptions,
): RpcWebSocket<unknown, unknown> {
  if (typeof transport.wsUrl !== "function") {
    throw new Error(
      "createRpcClient: transport does not implement `wsUrl()` required for WebSocket `.subscribe()`",
    )
  }
  const qs = opts.query ? encodeQuery(opts.query) : ""
  const fullPath = qs.length > 0 ? `${path}?${qs}` : path
  const wsUrl = transport.wsUrl(fullPath)
  const wsCtor = opts.WebSocket ?? transport.WebSocket
  return new RpcWebSocket(wsUrl, {
    ...(opts.protocols !== undefined && { protocols: opts.protocols }),
    ...(opts.maxQueueSize !== undefined && { maxQueueSize: opts.maxQueueSize }),
    ...(wsCtor !== undefined && { WebSocket: wsCtor }),
    ...(opts.decode !== undefined && { decode: opts.decode }),
    ...(opts.signal !== undefined && { signal: opts.signal }),
  })
}

function createProxyNode(
  transport: Transport,
  segments: readonly string[],
  resultTypes: boolean,
  verb?: { readonly prop: string; readonly method: HttpMethod | "WS" },
): unknown {
  const childSegments = verb ? [...segments, verb.prop] : segments
  const leafPath = buildPath(segments)
  return new Proxy(() => undefined, {
    get(_target, prop) {
      if (typeof prop === "symbol") {
        return prop === Symbol.toStringTag ? "HyperRpcClient" : undefined
      }
      if (verb) {
        if (prop === "method") return verb.method
        if (prop === "path") return leafPath
      }
      if (getIgnoredProps().has(prop)) return undefined
      if (Object.hasOwn(VERB_MAP, prop)) {
        return createProxyNode(transport, childSegments, resultTypes, {
          prop,
          method: VERB_MAP[prop]!,
        })
      }
      if (prop === "subscribe") {
        return createProxyNode(transport, childSegments, resultTypes, {
          prop,
          method: "WS",
        })
      }
      return createProxyNode(transport, [...childSegments, encodeStaticSegment(prop)], resultTypes)
    },
    apply(_target, _thisArg, args) {
      const arg = args[0]
      if (verb) {
        const isWs = verb.method === "WS"
        const paramEntry = extractVerbParamCall(arg, isWs)
        if (paramEntry !== null) {
          const [key, value] = paramEntry
          const encoded = key === "*" ? encodeWildcardPath(value) : encodePathSegment(key, value)
          return createProxyNode(transport, [...childSegments, encoded], resultTypes)
        }
        if (isWs) {
          const input =
            typeof arg === "object" && arg !== null && !Array.isArray(arg)
              ? (arg as WsCallOptions)
              : {}
          return openRpcWebSocket(transport, leafPath, input)
        }
        const input =
          typeof arg === "object" && arg !== null && !Array.isArray(arg)
            ? (arg as TransportCallOptions)
            : {}
        return sendTransportCall(transport, verb.method, leafPath, input, resultTypes)
      }
      if (typeof arg !== "object" || arg === null || Array.isArray(arg)) {
        throw new Error("createRpcClient: path parameter call expects an object like `({ id })`")
      }
      const entries = Object.entries(arg)
      if (entries.length !== 1) {
        throw new Error(
          `createRpcClient: path parameter call expects exactly 1 parameter key, received ${entries.length}`,
        )
      }
      const [key, value] = entries[0]!
      const encoded = key === "*" ? encodeWildcardPath(value) : encodePathSegment(key, value)
      return createProxyNode(transport, [...segments, encoded], resultTypes)
    },
  })
}

/**
 * Create an end-to-end typed RPC client directly from `typeof app` with zero codegen
 * and zero runtime server imports.
 *
 * @example
 * ```ts
 * import type { App } from "./server"
 * import { createRpcClient, fetchTransport } from "@hyper/client"
 *
 * const api = createRpcClient<App>(fetchTransport({ baseUrl: "http://localhost:3000" }))
 * const user = await api.users({ id: "42" }).get()
 * ```
 */
export function createRpcClient<App>(
  transport: Transport,
  opts: { readonly resultTypes: true },
): RpcClient<App, true>
export function createRpcClient<App>(
  transport: Transport,
  opts?: { readonly resultTypes?: false },
): RpcClient<App, false>
export function createRpcClient<App>(
  transport: Transport,
  opts?: ClientOptions<boolean>,
): RpcClient<App, boolean> {
  return createProxyNode(transport, [], opts?.resultTypes === true) as RpcClient<App, boolean>
}
