/**
 * createClient & routerToClient — typed RPC callers for Hyper apps.
 *
 * - `createClient(transport)` exposes the low-level `.call({ method, path, ... })` primitive.
 * - `routerToClient(router, transport, opts?)` mirrors a plain-object `TypedRoute` tree with
 *   inferred params/query/body/headers/output types and TanStack Query metadata.
 */

import type { HttpMethod, TypedResponse, TypedRoute } from "@hyper/core"
import type { HyperRpcError, Result, Transport } from "./types.ts"

type UnwrapSuccessOutput<U> =
  U extends TypedResponse<infer S, infer B>
    ? `${S}` extends `${4 | 5}${number}`
      ? never
      : B
    : U extends Response
      ? unknown
      : U

type UnwrapAnyOutput<U> =
  U extends TypedResponse<infer _S, infer B> ? B : U extends Response ? unknown : U

/** Unwrap `Promise<T>`, `TypedResponse<S, B>`, and `Response` for HTTP client success payloads. */
export type UnwrapClientOutput<O> = [UnwrapSuccessOutput<Awaited<O>>] extends [never]
  ? UnwrapAnyOutput<Awaited<O>>
  : UnwrapSuccessOutput<Awaited<O>>

// Shared internal type utilities reused by `rpc.ts`.
export type IsUnknown<T> = unknown extends T ? true : false

type IsEmptyObjectSingle<T> = keyof T extends never
  ? true
  : [T[keyof T]] extends [never]
    ? true
    : false

export type IsEmptyObject<T> = [T] extends [never]
  ? true
  : (T extends unknown ? IsEmptyObjectSingle<T> : never) extends true
    ? true
    : false

type HasRequiredKeysSingle<T> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? never : K
}[keyof T] extends never
  ? false
  : true

export type HasRequiredKeys<T> = [T] extends [never]
  ? false
  : (T extends unknown ? HasRequiredKeysSingle<T> : never) extends true
    ? true
    : false

export type Simplify<T> = { [K in keyof T]: T[K] } & {}

export type FieldPart<Key extends string, T, Fallback> =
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

export type BodyPart<M extends HttpMethod, B> = M extends "GET" | "HEAD"
  ? {}
  : IsUnknown<B> extends true
    ? { readonly body?: unknown }
    : undefined extends B
      ? { readonly body?: ClientBodyInput<Exclude<B, undefined>> }
      : { readonly body: ClientBodyInput<B> }

// Stand-alone structural shape so untyped plain routes also work without casts.
type CallableRouteLike = {
  readonly method: string
  readonly path: string
  readonly meta?: unknown
}

type RouterLike = {
  readonly [key: string]: CallableRouteLike | RouterLike
}

export interface ClientCallInput {
  readonly params?: Record<string, string | number>
  readonly query?: Record<string, unknown>
  readonly body?: unknown
  readonly headers?: Record<string, string>
  readonly signal?: AbortSignal
}

export interface ClientOptions<ResultMode extends boolean = false> {
  /** Return `{ ok: true, data } | { ok: false, error }` instead of throwing on 4xx/5xx. */
  readonly resultTypes?: ResultMode
}

export interface ClientLeaf {
  <T = unknown>(input?: ClientCallInput): Promise<T>
  readonly method: string
  readonly path: string
}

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

type TypedRouteInput<M extends HttpMethod, P, Q, B, H> = ParamsPart<P> &
  FieldPart<"query", Q, Record<string, unknown>> &
  BodyPart<M, B> &
  FieldPart<"headers", H, Record<string, string>> & {
    readonly signal?: AbortSignal
  }

export type TypedClientLeaf<I, O, ResultMode extends boolean = false> =
  IsUnknown<O> extends true
    ? {
        <T = unknown>(
          ...args: HasRequiredKeys<I> extends true ? [input: Simplify<I>] : [input?: Simplify<I>]
        ): Promise<ResultMode extends true ? Result<T> : T>
        readonly method: string
        readonly path: string
      }
    : {
        (
          ...args: HasRequiredKeys<I> extends true ? [input: Simplify<I>] : [input?: Simplify<I>]
        ): Promise<ResultMode extends true ? Result<O> : O>
        readonly method: string
        readonly path: string
      }

export type ClientTree<R, ResultMode extends boolean = false> = {
  readonly [K in keyof R]: R[K] extends TypedRoute<
    infer M,
    infer P,
    infer Q,
    infer B,
    infer H,
    infer O,
    infer _Path
  >
    ? TypedClientLeaf<TypedRouteInput<M, P, Q, B, H>, UnwrapClientOutput<O>, ResultMode>
    : R[K] extends CallableRouteLike
      ? ClientLeaf
      : R[K] extends RouterLike
        ? ClientTree<R[K], ResultMode>
        : unknown
}

export interface ClientCallRequest {
  readonly method: string
  readonly path: string
  readonly params?: Record<string, string | number>
  readonly query?: Record<string, unknown>
  readonly body?: unknown
  readonly headers?: Record<string, string>
  readonly signal?: AbortSignal
}

/**
 * We expose the transport directly. Codegen emits a thin wrapper with
 * the proper TypeScript shape for the user; the runtime is identical.
 */
export interface ClientContract {
  call<T = unknown>(input: {
    method: string
    path: string
    params?: Record<string, string | number>
    query?: Record<string, unknown>
    body?: unknown
    headers?: Record<string, string>
    signal?: AbortSignal
  }): Promise<T>
}

export interface TransportCallOptions {
  readonly query?: Record<string, unknown>
  readonly body?: unknown
  readonly headers?: Record<string, string>
  readonly signal?: AbortSignal
}

/** Shared transport execution for an already-resolved URL path (used by `client.ts` and `rpc.ts`). */
export async function sendTransportCall<T = unknown>(
  transport: Transport,
  method: string,
  path: string,
  opts: TransportCallOptions,
  resultTypes: boolean,
): Promise<T | Result<T>> {
  const qs = opts.query ? encodeQuery(opts.query) : ""
  const url = qs.length > 0 ? `${path}?${qs}` : path
  const res = await transport.request({
    method,
    url,
    ...(opts.headers ? { headers: opts.headers } : {}),
    ...(opts.body !== undefined ? { body: opts.body } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  if (res.status >= 400) {
    const err = extractError(res.data, res.status)
    if (resultTypes) return { ok: false, error: err }
    throw Object.assign(new Error(err.message), err)
  }
  return resultTypes ? { ok: true, data: res.data as T } : (res.data as T)
}

/** Shared low-level call runner supporting both throwing and `Result<T>` modes. */
export async function executeClientCall<T = unknown>(
  transport: Transport,
  input: ClientCallRequest,
  resultTypes: false,
): Promise<T>
export async function executeClientCall<T = unknown>(
  transport: Transport,
  input: ClientCallRequest,
  resultTypes: true,
): Promise<Result<T>>
export async function executeClientCall<T = unknown>(
  transport: Transport,
  input: ClientCallRequest,
  resultTypes: boolean,
): Promise<T | Result<T>>
export async function executeClientCall<T = unknown>(
  transport: Transport,
  input: ClientCallRequest,
  resultTypes: boolean,
): Promise<T | Result<T>> {
  const path = applyPathParams(input.path, input.params)
  return sendTransportCall<T>(transport, input.method, path, input, resultTypes)
}

export function createClient(transport: Transport): ClientContract {
  return {
    call<T = unknown>(input: Parameters<ClientContract["call"]>[0]): Promise<T> {
      return executeClientCall<T>(transport, input, false)
    },
  }
}

export function applyPathParams(
  path: string,
  params: Readonly<Record<string, string | number>> = {},
): string {
  return path.replace(/:([A-Za-z0-9_]+)|\*/g, (match, k?: string) => {
    if (match === "*") {
      if (!Object.hasOwn(params, "*")) throw new Error("missing path param *")
      const v = params["*"]
      if (v === undefined) throw new Error("missing path param *")
      return encodeWildcardPath(v)
    }
    const name = k!
    if (!Object.hasOwn(params, name)) throw new Error(`missing path param :${name}`)
    const v = params[name]
    if (v === undefined) throw new Error(`missing path param :${name}`)
    return encodePathSegment(name, v)
  })
}

const PRE_ENCODED_SEPARATOR_RE = /%(?:2f|5c|00)/i
const PRE_ENCODED_DOT_SEGMENT_RE = /^(?:\.|%2e){1,2}$/i

/** Reject empty segments, dot-segments, separators, NUL bytes, and pre-encoded equivalents. */
export function hasUnsafeSegment(seg: string): boolean {
  if (seg === "" || seg === "." || seg === "..") return true
  if (seg.includes("/") || seg.includes("\\") || seg.includes("\0")) return true
  if (seg.includes("%")) {
    if (PRE_ENCODED_SEPARATOR_RE.test(seg) || PRE_ENCODED_DOT_SEGMENT_RE.test(seg)) return true
    try {
      const decoded = decodeURIComponent(seg)
      if (
        decoded === "." ||
        decoded === ".." ||
        decoded.includes("/") ||
        decoded.includes("\\") ||
        decoded.includes("\0")
      ) {
        return true
      }
    } catch {
      // Malformed percent sequence is encoded literally by encodeURIComponent.
    }
  }
  return false
}

/** Validate and URL-encode a single dynamic path parameter value (blocks traversal & separators). */
export function encodePathSegment(name: string, value: unknown): string {
  if (value === undefined || value === null) {
    throw new Error(`missing path param :${name}`)
  }
  const str = String(value)
  if (hasUnsafeSegment(str)) {
    throw new Error(`path param :${name} contains an invalid path segment`)
  }
  return encodeURIComponent(str)
}

/** Validate and URL-encode a wildcard `*` path value segment-by-segment. */
export function encodeWildcardPath(value: unknown): string {
  if (value === undefined || value === null) {
    throw new Error("missing wildcard path param *")
  }
  const str = String(value)
  if (str === "" || str.startsWith("/") || str.includes("\\") || str.includes("\0")) {
    throw new Error(`wildcard path param * contains invalid path "${str}"`)
  }
  const parts = str.split("/")
  const encoded: string[] = []
  for (const part of parts) {
    if (hasUnsafeSegment(part)) {
      throw new Error(`wildcard path param * contains invalid segment "${part}"`)
    }
    encoded.push(encodeURIComponent(part))
  }
  return encoded.join("/")
}

/** Lists repeat the key: `{ tag: ["a", "b"] }` is `tag=a&tag=b`. */
function encodeQuery(q: Record<string, unknown>): string {
  let out = ""
  for (const [k, v] of Object.entries(q)) {
    for (const item of Array.isArray(v) ? v : [v]) {
      if (item === undefined || item === null) continue
      if (out.length > 0) out += "&"
      const text = item instanceof Date ? item.toISOString() : String(item)
      out += `${encodeURIComponent(k)}=${encodeURIComponent(text)}`
    }
  }
  return out
}

/** Reads both `{ error: { code, message } }` and a top-level `{ code, message }`. */
function extractError(data: unknown, status: number): HyperRpcError {
  const body = (data !== null && typeof data === "object" ? data : {}) as Record<string, unknown>
  const nested = body.error
  const e = (nested !== null && typeof nested === "object" ? nested : body) as Record<
    string,
    unknown
  >
  const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
  const why = text(e.why)
  const fix = text(e.fix)
  return {
    status,
    code: text(e.code) ?? text(nested) ?? "unknown",
    message: text(e.message) ?? `HTTP ${status}`,
    ...(why !== undefined && { why }),
    ...(fix !== undefined && { fix }),
    ...(e.details !== undefined && { details: e.details }),
  }
}

/**
 * routerToClient — mirrors a plain-object router tree at runtime, replacing
 * each CallableRoute leaf with a typed function that invokes the transport.
 */
export function routerToClient<R extends RouterLike>(
  router: R,
  transport: Transport,
  opts: { readonly resultTypes: true },
): ClientTree<R, true>
export function routerToClient<R extends RouterLike>(
  router: R,
  transport: Transport,
  opts?: { readonly resultTypes?: false },
): ClientTree<R, false>
export function routerToClient<R extends RouterLike>(
  router: R,
  transport: Transport,
  opts?: ClientOptions<boolean>,
): ClientTree<R, boolean> {
  const resultTypes = opts?.resultTypes === true
  const walk = (node: unknown): unknown => {
    if (!node || typeof node !== "object") return node
    if (isRoute(node)) {
      const r = node as CallableRouteLike
      const leaf = (input?: ClientCallInput) =>
        executeClientCall(
          transport,
          {
            method: r.method,
            path: r.path,
            ...(input?.params && { params: input.params }),
            ...(input?.query && { query: input.query }),
            ...(input?.body !== undefined && { body: input.body }),
            ...(input?.headers && { headers: input.headers }),
            ...(input?.signal && { signal: input.signal }),
          },
          resultTypes,
        )
      // TanStack Query keys are built from these.
      return Object.assign(leaf, { method: r.method, path: r.path })
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = walk(v)
    return out
  }
  return walk(router) as ClientTree<R, boolean>
}

function isRoute(x: unknown): boolean {
  return Boolean(
    x &&
    typeof x === "object" &&
    typeof (x as { method?: unknown }).method === "string" &&
    typeof (x as { path?: unknown }).path === "string" &&
    typeof (x as { handler?: unknown }).handler === "function",
  )
}
