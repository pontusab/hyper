/**
 * createClient & routerToClient — typed RPC callers for Hyper apps.
 *
 * - `createClient(transport)` exposes the low-level `.call({ method, path, ... })` primitive.
 * - `routerToClient(router, transport, opts?)` mirrors a plain-object `TypedRoute` tree with
 *   inferred params/query/body/headers/output types and TanStack Query metadata.
 */

import type { HttpMethod, SseEvent, SseResponse, TypedResponse, TypedRoute } from "@hyper/core"
import { type ClientSseEvent, parseSseStream } from "./sse.ts"
import { defaultDecode } from "./transport.ts"
import type { HttpErrorStatus, HyperRpcError, Result, Transport } from "./types.ts"

type IsErrorStatus<S extends number> = `${S}` extends `${4 | 5}${number}` ? true : false

/** Map a server `SseEvent` union into a discriminated client SSE event union. */
export type SseClientEventOf<E, Format extends "text" | "json"> =
  E extends SseEvent<infer D>
    ? {
        readonly type: "event" extends keyof E
          ? E extends { readonly event: infer Ev extends string }
            ? Ev
            : string
          : "message"
        readonly data: Format extends "json" ? D : string
        readonly id?: string
      }
    : ClientSseEvent<Format extends "json" ? unknown : string>

type SseClientStream<E, Format extends "text" | "json"> = AsyncGenerator<
  SseClientEventOf<E, Format>
>

type UnwrapSuccessOutput<U> =
  U extends SseResponse<infer E, infer Format>
    ? SseClientStream<E, Format>
    : U extends unknown
      ? "__hyper" extends keyof U
        ? U extends TypedResponse<infer S, infer B>
          ? IsErrorStatus<S> extends true
            ? never
            : B
          : never
        : U extends Response
          ? unknown
          : U
      : never

type UnwrapAnyOutput<U> =
  U extends SseResponse<infer E, infer Format>
    ? SseClientStream<E, Format>
    : U extends unknown
      ? "__hyper" extends keyof U
        ? U extends TypedResponse<infer _S, infer B>
          ? B
          : never
        : U extends Response
          ? unknown
          : U
      : never

/** Unwrap `Promise<T>`, `SseResponse<E, F>`, `TypedResponse<S, B>`, and `Response` for HTTP client success payloads. */
export type UnwrapClientOutput<O> = [UnwrapSuccessOutput<Awaited<O>>] extends [never]
  ? UnwrapAnyOutput<Awaited<O>>
  : UnwrapSuccessOutput<Awaited<O>>

type DeclaredSuccessBranches<U> =
  U extends SseResponse<infer E, infer Format>
    ? {
        readonly ok: true
        readonly status: 200
        readonly data: SseClientStream<E, Format>
      }
    : U extends unknown
      ? "__hyper" extends keyof U
        ? U extends TypedResponse<infer S, infer B>
          ? IsErrorStatus<S> extends true
            ? never
            : { readonly ok: true; readonly status: S; readonly data: B }
          : never
        : U extends Response
          ? { readonly ok: true; readonly status: number; readonly data: unknown }
          : U extends null | undefined
            ? { readonly ok: true; readonly status: 204; readonly data: U }
            : { readonly ok: true; readonly status: 200; readonly data: U }
      : never

type DeclaredErrorBranches<U> = U extends unknown
  ? "__hyper" extends keyof U
    ? U extends TypedResponse<infer S, infer B>
      ? IsErrorStatus<S> extends true
        ? { readonly ok: false; readonly status: S; readonly error: B }
        : never
      : never
    : never
  : never

/** True when `O` declares at least one typed 4xx/5xx `TypedResponse` branch. */
export type HasDeclaredErrors<O> = [DeclaredErrorBranches<Awaited<O>>] extends [never]
  ? false
  : true

type DeclaredErrorStatuses<U> = U extends unknown
  ? "__hyper" extends keyof U
    ? U extends TypedResponse<infer S, unknown>
      ? IsErrorStatus<S> extends true
        ? S
        : never
      : never
    : never
  : never

type FallbackErrorBranch<U> = [Exclude<HttpErrorStatus, DeclaredErrorStatuses<U>>] extends [never]
  ? never
  : {
      readonly ok: false
      readonly status: Exclude<HttpErrorStatus, DeclaredErrorStatuses<U>>
      readonly error: HyperRpcError
    }

/**
 * Discriminated per-status `Result` union for `resultTypes: true`.
 * Narrows `res.data` on 2xx statuses and `res.error` on declared 4xx/5xx statuses
 * without mixing `HyperRpcError` into explicitly declared error statuses.
 */
export type StatusResult<O> =
  | DeclaredSuccessBranches<Awaited<O>>
  | DeclaredErrorBranches<Awaited<O>>
  | FallbackErrorBranch<Awaited<O>>

/** True when a route output type includes an `SseResponse`. */
export type HasSseOutput<O> = [
  Extract<Awaited<O>, SseResponse<SseEvent<unknown>, "text" | "json">>,
] extends [never]
  ? false
  : true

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
  /** Maximum buffered SSE event size in bytes when calling an SSE route (default: 1 MiB). */
  readonly maxEventBytes?: number
}

export interface ClientOptions<ResultMode extends boolean = false> {
  /** Return discriminated `{ ok: true, status, data } | { ok: false, status, error }` instead of throwing on 4xx/5xx. */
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

type TypedRouteInput<M extends HttpMethod, P, Q, B, H, O = unknown> = ParamsPart<P> &
  FieldPart<"query", Q, Record<string, unknown>> &
  BodyPart<M, B> &
  FieldPart<"headers", H, Record<string, string>> & {
    readonly signal?: AbortSignal
  } & (HasSseOutput<O> extends true ? { readonly maxEventBytes?: number } : {})

export type TypedClientLeaf<I, RawO, ResultMode extends boolean = false> =
  IsUnknown<UnwrapClientOutput<RawO>> extends true
    ? ResultMode extends true
      ? HasDeclaredErrors<RawO> extends true
        ? {
            (
              ...args: HasRequiredKeys<I> extends true
                ? [input: Simplify<I>]
                : [input?: Simplify<I>]
            ): Promise<StatusResult<RawO>>
            readonly method: string
            readonly path: string
          }
        : {
            <T = unknown>(
              ...args: HasRequiredKeys<I> extends true
                ? [input: Simplify<I>]
                : [input?: Simplify<I>]
            ): Promise<Result<T>>
            readonly method: string
            readonly path: string
          }
      : {
          <T = unknown>(
            ...args: HasRequiredKeys<I> extends true ? [input: Simplify<I>] : [input?: Simplify<I>]
          ): Promise<T>
          readonly method: string
          readonly path: string
        }
    : {
        (
          ...args: HasRequiredKeys<I> extends true ? [input: Simplify<I>] : [input?: Simplify<I>]
        ): Promise<ResultMode extends true ? StatusResult<RawO> : UnwrapClientOutput<RawO>>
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
    ? TypedClientLeaf<TypedRouteInput<M, P, Q, B, H, O>, O, ResultMode>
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
  readonly maxEventBytes?: number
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
    maxEventBytes?: number
  }): Promise<T>
}

export interface TransportCallOptions {
  readonly query?: Record<string, unknown>
  readonly body?: unknown
  readonly headers?: Record<string, string>
  readonly signal?: AbortSignal
  readonly maxEventBytes?: number
}

const SSE_CT_RE = /^text\/event-stream\b/i

function createRpcErrorInstance(err: HyperRpcError): Error {
  const thrown = new Error(err.message)
  const target = thrown as unknown as Record<string, unknown>
  for (const [k, v] of Object.entries(err)) {
    if (
      k === "name" ||
      k === "stack" ||
      k === "__proto__" ||
      k === "constructor" ||
      k === "prototype"
    ) {
      continue
    }
    target[k] = v
  }
  return thrown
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
  const req = {
    method,
    url,
    ...(opts.headers ? { headers: opts.headers } : {}),
    ...(opts.body !== undefined ? { body: opts.body } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  }

  let status: number
  let data: unknown
  if (transport.stream) {
    const res = await transport.stream(req)
    status = res.status
    const ct = res.headers.get("content-type") ?? ""
    if (status < 400 && SSE_CT_RE.test(ct)) {
      const stream = parseSseStream(
        res,
        opts.maxEventBytes !== undefined ? { maxEventBytes: opts.maxEventBytes } : undefined,
      )
      return resultTypes ? { ok: true, status, data: stream as T } : (stream as T)
    }
    data = transport.decode ? await transport.decode(res) : await defaultDecode(res)
  } else {
    const res = await transport.request(req)
    status = res.status
    data = res.data
  }

  if (status >= 400) {
    const err = extractError(data, status)
    if (resultTypes) return { ok: false, status, error: err }
    throw createRpcErrorInstance(err)
  }
  return resultTypes ? { ok: true, status, data: data as T } : (data as T)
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
export function encodeQuery(q: Record<string, unknown>): string {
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

/**
 * Reads `{ error: { code, message } }`, top-level `{ code, message }`, and custom
 * per-status JSON error payloads while preserving custom fields safely.
 */
function extractError(data: unknown, status: number): HyperRpcError {
  const body = (
    data !== null && typeof data === "object" && !Array.isArray(data) ? data : {}
  ) as Record<string, unknown>
  const nested = body.error
  const bodyKeys = Object.keys(body)
  const isErrorEnvelope =
    bodyKeys.length === 1 && nested !== null && typeof nested === "object" && !Array.isArray(nested)
  const e = (isErrorEnvelope ? nested : body) as Record<string, unknown>
  const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
  const why = text(e.why) ?? text(e.detail)
  const fix = text(e.fix)
  const out: Record<string, unknown> = {
    status,
    code: text(e.code) ?? text(nested) ?? "unknown",
    message: text(e.message) ?? text(e.title) ?? `HTTP ${status}`,
    ...(why !== undefined && { why }),
    ...(fix !== undefined && { fix }),
    ...(e.details !== undefined && { details: e.details }),
  }
  for (const [k, v] of Object.entries(e)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue
    if (!Object.hasOwn(out, k)) out[k] = v
  }
  return out as unknown as HyperRpcError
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
            ...(input?.maxEventBytes !== undefined && { maxEventBytes: input.maxEventBytes }),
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
