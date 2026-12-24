/**
 * Standalone in-process invocation (`invoke(api, input)`) with 100% `fetch()` parity.
 */

import { setClientIp } from "../http/client-ip.ts"
import { withRequestContextOverride } from "../runtime/context.ts"
import { hasBody } from "../runtime/dispatch.ts"
import { HyperError } from "../security/error.ts"
import { type AppContext, type AppLike, type HttpMethod, resolveApp } from "../types.ts"

export interface InvokeInput {
  readonly method: HttpMethod
  readonly path: string
  readonly params?: Record<string, string>
  readonly query?: Record<string, unknown>
  readonly body?: unknown
  readonly headers?: Record<string, string>
  /** Peer address exposed to `clientIp()` in tests. */
  readonly clientIp?: string
  /** Per-call context merged over static/derived `ctx` without mutating app state. */
  readonly ctx?: Partial<AppContext>
}

export interface InvokeResult {
  readonly status: number
  readonly data: unknown
  readonly headers: Headers
}

/**
 * Execute a request in-process through the full `fetch()` pipeline (plugins, middleware,
 * validation, timeout, security headers, and error formatting).
 *
 * @example
 * ```ts
 * const res = await invoke(api, { method: "GET", path: "/users/:id", params: { id: "42" } })
 * ```
 */
export async function invoke(api: AppLike, input: InvokeInput): Promise<InvokeResult> {
  const resolved = resolveApp(api)
  const rawPath = input.path.startsWith("/") ? input.path : `/${input.path}`
  const path = input.params
    ? rawPath.replace(/:([A-Za-z0-9_]+)/g, (_, k: string) => {
        const v =
          input.params !== undefined && Object.hasOwn(input.params, k) ? input.params[k] : undefined
        if (v === undefined) {
          throw new HyperError({
            status: 400,
            code: "missing_path_param",
            message: `invoke: missing path param :${k}`,
          })
        }
        if (v === "" || v === "." || v === "..") {
          throw new HyperError({
            status: 400,
            code: "invalid_path_param",
            message: `Path param :${k} cannot be empty, ".", or ".."`,
          })
        }
        return encodeURIComponent(v)
      })
    : rawPath
  const url = new URL(`http://local${path}`)
  if (input.query) {
    for (const [k, v] of Object.entries(input.query)) {
      for (const item of Array.isArray(v) ? v : [v]) {
        if (item !== undefined) {
          url.searchParams.append(k, item instanceof Date ? item.toISOString() : String(item))
        }
      }
    }
  }
  const headers = new Headers(input.headers)
  const body = hasBody(input.method) ? encodeInvokeBody(input.body, headers) : undefined
  const req = new Request(url, {
    method: input.method,
    headers,
    ...(body !== undefined && { body }),
  })
  if (input.clientIp !== undefined) setClientIp(req, input.clientIp)

  const res = await (input.ctx === undefined
    ? resolved.fetch(req)
    : withRequestContextOverride(req, input.ctx as AppContext, () => resolved.fetch(req)))

  const text = await res.text()
  const ct = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase()
  const data =
    ct === "application/json" || ct.endsWith("+json")
      ? text === ""
        ? null
        : JSON.parse(text)
      : text
  return { status: res.status, data, headers: res.headers }
}

function encodeInvokeBody(body: unknown, headers: Headers): BodyInit | undefined {
  if (body === undefined) return undefined
  if (body instanceof FormData) {
    headers.delete("content-type")
    return body
  }
  if (body instanceof URLSearchParams || body instanceof Blob || body instanceof ReadableStream) {
    return body
  }
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream")
    return body as BodyInit
  }
  if (typeof body === "string" && headers.has("content-type")) return body
  if (!headers.has("content-type")) headers.set("content-type", "application/json")
  return JSON.stringify(body)
}
