/**
 * createClient — a typed-ish RPC client. The generics are threaded so that
 * if you hand a `PlainRouter` shape to `createClient`, you get dot-paths.
 *
 * Example:
 *   const api = createClient<typeof router>(fetchTransport({ baseUrl }))
 *   await api.users.list()
 *   await api.users.create({ title: "x" })
 */

import type { HyperRpcError, Transport } from "./types.ts"

// Stand-alone clone of the core PlainRouter shape to avoid a type dep.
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

export interface ClientLeaf {
  <T = unknown>(input?: ClientCallInput): Promise<T>
  readonly method: string
  readonly path: string
}

export type ClientTree<R> = {
  readonly [K in keyof R]: R[K] extends CallableRouteLike
    ? ClientLeaf
    : R[K] extends RouterLike
      ? ClientTree<R[K]>
      : unknown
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

export function createClient(transport: Transport): ClientContract {
  return {
    async call<T = unknown>(input: Parameters<ClientContract["call"]>[0]): Promise<T> {
      const path = applyPathParams(input.path, input.params)
      const qs = input.query ? encodeQuery(input.query) : ""
      const url = qs.length > 0 ? `${path}?${qs}` : path
      const res = await transport.request({
        method: input.method,
        url,
        ...(input.headers ? { headers: input.headers } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      })
      if (res.status >= 400) {
        const err = extractError(res.data, res.status)
        throw Object.assign(new Error(err.message), err)
      }
      return res.data as T
    },
  }
}

export function applyPathParams(
  path: string,
  params: Readonly<Record<string, string | number>> = {},
): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, (_, k: string) => {
    if (!Object.hasOwn(params, k)) throw new Error(`missing path param :${k}`)
    const v = params[k]
    if (v === undefined) throw new Error(`missing path param :${k}`)
    // URL parsing collapses dot segments, so these would reach a different route.
    const value = String(v)
    if (value === "" || value === "." || value === "..") {
      throw new Error(`path param :${k} can't be empty, "." or ".."`)
    }
    return encodeURIComponent(value)
  })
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
 * each CallableRoute leaf with a function that invokes the transport.
 * Codegen emits a static `.d.ts` equivalent; this is the runtime twin.
 */
export function routerToClient<R extends RouterLike>(
  router: R,
  transport: Transport,
): ClientTree<R> {
  const client = createClient(transport)
  const walk = (node: unknown): unknown => {
    if (!node || typeof node !== "object") return node
    if (isRoute(node)) {
      const r = node as CallableRouteLike
      const leaf = async <T = unknown>(input?: ClientCallInput): Promise<T> =>
        client.call<T>({
          method: r.method,
          path: r.path,
          ...(input?.params && { params: input.params }),
          ...(input?.query && { query: input.query }),
          ...(input?.body !== undefined && { body: input.body }),
          ...(input?.headers && { headers: input.headers }),
          ...(input?.signal && { signal: input.signal }),
        })
      // TanStack Query keys are built from these.
      return Object.assign(leaf, { method: r.method, path: r.path })
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = walk(v)
    return out
  }
  return walk(router) as ClientTree<R>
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
