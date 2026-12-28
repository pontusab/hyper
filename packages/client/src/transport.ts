/**
 * Default fetch-backed transport.
 *
 * Supports JSON by default; a wire-format hook (MessagePack, etc.) can
 * be added by passing a custom `encode`/`decode` pair.
 */

import type { Transport, TransportRequest, TransportResponse } from "./types.ts"

/** Fetch-compatible function accepted by `fetchTransport` (supports `globalThis.fetch` and in-process `app.fetch` shims). */
export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response> | Response

export interface FetchTransportConfig {
  readonly baseUrl: string
  /** Sent with every request. Pass a function for values that change, such as a token. */
  readonly headers?:
    Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>)
  readonly fetch?: FetchLike
  /** Custom `WebSocket` constructor used by typed `.subscribe()` calls. */
  readonly WebSocket?: typeof WebSocket
  readonly encode?: (body: unknown) => BodyInit | undefined
  readonly decode?: (res: Response) => Promise<unknown>
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

function hasBinaryField(obj: Record<string, unknown>): boolean {
  for (const v of Object.values(obj)) {
    if (v instanceof Blob) return true
    if (Array.isArray(v) && v.some((item) => item instanceof Blob)) return true
  }
  return false
}

function objectToFormData(obj: Record<string, unknown>): FormData {
  const fd = new FormData()
  const append = (key: string, val: unknown): void => {
    if (val === undefined) return
    if (val instanceof Blob) fd.append(key, val)
    else if (val instanceof Date) fd.append(key, val.toISOString())
    else if (typeof val === "object" && val !== null) fd.append(key, JSON.stringify(val))
    else fd.append(key, String(val))
  }
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v)) {
      for (const item of v) append(k, item)
    } else {
      append(k, v)
    }
  }
  return fd
}

/** Strings are JSON too, unless the caller set a content type and so encoded the body already. */
function encodeBody(body: unknown, headers: Headers): BodyInit | undefined {
  if (body === undefined || body === null) return undefined
  if (body instanceof FormData) {
    headers.delete("content-type") // fetch adds one with the right boundary.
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
  if (isPlainObject(body) && hasBinaryField(body)) {
    headers.delete("content-type") // fetch adds multipart/form-data with the right boundary.
    return objectToFormData(body)
  }
  if (!headers.has("content-type")) headers.set("content-type", "application/json")
  return JSON.stringify(body)
}

export const defaultDecode = async (res: Response): Promise<unknown> => {
  const ct = res.headers.get("content-type") ?? ""
  if (/^application\/([^;]+\+)?json\b/i.test(ct)) {
    const text = await res.text()
    if (text === "") return undefined
    try {
      return JSON.parse(text)
    } catch (e) {
      // The status says more than a complaint about the body of an error page.
      if (!res.ok) return text
      throw e
    }
  }
  if (ct.startsWith("text/")) return res.text()
  const bytes = await res.arrayBuffer()
  return ct === "" && bytes.byteLength === 0 ? undefined : bytes
}

async function buildFetchCall(
  cfg: FetchTransportConfig,
  cleanBase: string,
  input: TransportRequest,
): Promise<{ readonly url: string; readonly init: RequestInit & { duplex?: "half" } }> {
  const headers = new Headers(typeof cfg.headers === "function" ? await cfg.headers() : cfg.headers)
  for (const [name, value] of Object.entries(input.headers ?? {})) headers.set(name, value)
  if (cfg.encode && !headers.has("content-type")) {
    headers.set("content-type", "application/json")
  }
  const body = cfg.encode ? cfg.encode(input.body) : encodeBody(input.body, headers)
  const url = joinUrl(cleanBase, input.url)
  const init: RequestInit & { duplex?: "half" } = { method: input.method, headers }
  if (body !== undefined) init.body = body
  if (body instanceof ReadableStream) init.duplex = "half"
  if (input.signal) init.signal = input.signal
  return { url, init }
}

export function fetchTransport(cfg: FetchTransportConfig): Transport {
  const decode = cfg.decode ?? defaultDecode
  const fetchImpl = cfg.fetch ?? globalThis.fetch.bind(globalThis)
  const cleanBase = cfg.baseUrl.replace(/\/+$/, "")
  return {
    async request(input: TransportRequest): Promise<TransportResponse> {
      const { url, init } = await buildFetchCall(cfg, cleanBase, input)
      const res = await fetchImpl(url, init)
      const data = await decode(res)
      return { status: res.status, data, headers: res.headers }
    },
    async stream(input: TransportRequest): Promise<Response> {
      const { url, init } = await buildFetchCall(cfg, cleanBase, input)
      const res = await fetchImpl(url, init)
      return res
    },
    decode,
    wsUrl(path: string): string {
      return toWebSocketUrl(cleanBase, path)
    },
    ...(cfg.WebSocket !== undefined && { WebSocket: cfg.WebSocket }),
  }
}

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/

function joinUrl(cleanBase: string, path: string): string {
  const trimmed = path.trimStart()
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.startsWith("\\")) {
    throw new Error(`fetchTransport: protocol-relative path "${path}" is not allowed`)
  }
  if (SCHEME_RE.test(trimmed)) {
    if (cleanBase.length > 0) {
      throw new Error(
        `fetchTransport: absolute URL "${path}" is not allowed when baseUrl is configured`,
      )
    }
    if (!/^https?:/i.test(trimmed)) {
      throw new Error(`fetchTransport: unsupported URL scheme in "${path}"`)
    }
    return trimmed
  }
  return path.charCodeAt(0) === 47 /* '/' */ ? `${cleanBase}${path}` : `${cleanBase}/${path}`
}

function toWebSocketUrl(cleanBase: string, path: string): string {
  const joined = joinUrl(cleanBase, path)
  let parsed: URL
  try {
    parsed = new URL(joined)
  } catch {
    throw new Error(
      `fetchTransport: cannot resolve WebSocket URL from "${joined}". Provide an absolute http(s) baseUrl.`,
    )
  }
  if (parsed.protocol === "http:") parsed.protocol = "ws:"
  else if (parsed.protocol === "https:") parsed.protocol = "wss:"
  else if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`fetchTransport: unsupported WebSocket scheme "${parsed.protocol}"`)
  }
  return parsed.toString()
}
