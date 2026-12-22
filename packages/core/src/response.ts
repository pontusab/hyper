/**
 * Return helpers + response coercion.
 *
 * The philosophy: handlers return values. The framework converts those
 * into `Response` objects with correct status codes. Helpers make the
 * status explicit at the return site and keep TypeScript inference clean.
 *
 * Perf architecture (Bun 1.5 Rust Headers + AOT):
 * - Headers are pre-constructed as native Rust `Headers` instances inside
 *   frozen `ResponseInit` templates — empirically >2x faster than plain
 *   JS Record objects on Bun 1.5 (189ns vs 415ns per Response).
 * - A single-slot reference (`lastPrebakedResponse`) lets `finalize()`
 *   short-circuit via a single pointer comparison (`res === lastPrebakedResponse`)
 *   with zero native `Headers.has()` FFI calls and zero `Response` mutation.
 * - `Bun.file()` passes directly to `new Response(file)` so Bun uses
 *   kernel zero-copy `sendfile` and Bun 1.5's native 404/403 status codes.
 */

import type { HyperError } from "./error.ts"
import { DEFAULT_RESPONSE_HEADERS } from "./security.ts"
import type { BunFileLike, HandlerReturn } from "./types.ts"

let utf8Encoder: TextEncoder | null = null
function getEncoder(): TextEncoder {
  if (utf8Encoder === null) utf8Encoder = new TextEncoder()
  return utf8Encoder
}

const JSON_HEADERS_REC: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  ...DEFAULT_RESPONSE_HEADERS,
})

const TEXT_HEADERS_REC: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/plain; charset=utf-8",
  ...DEFAULT_RESPONSE_HEADERS,
})

const HTML_HEADERS_REC: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  ...DEFAULT_RESPONSE_HEADERS,
})

/** Pre-constructed native Rust Headers — cloned natively in ~189ns on Bun 1.5. */
const PREBAKED_SECURITY_HEADERS: Headers = new Headers(DEFAULT_RESPONSE_HEADERS)
export const PREBAKED_JSON_HEADERS: Headers = new Headers(JSON_HEADERS_REC)
export const PREBAKED_TEXT_HEADERS: Headers = new Headers(TEXT_HEADERS_REC)

/** Unfrozen 200 ResponseInit templates — omit redundant `status: 200` for faster WebIDL init on Bun 1.5. */
export const INIT_JSON_200: ResponseInit = { headers: PREBAKED_JSON_HEADERS }
export const INIT_TEXT_200: ResponseInit = { headers: PREBAKED_TEXT_HEADERS }
let initHtml200: ResponseInit | null = null
export const INIT_NO_CONTENT_204: ResponseInit = {
  status: 204,
  headers: PREBAKED_SECURITY_HEADERS,
}
export const INIT_NO_CONTENT_204_MINIMAL: ResponseInit = { status: 204 }

const JSON_INIT_CACHE: Record<number, ResponseInit> = { 200: INIT_JSON_200 }

/**
 * Single-slot tracker for the most recently constructed prebaked Response.
 * Keeps native `Response` objects completely unmutated (optimal for AOT)
 * while letting `finalize()` verify prebaked headers in 1 pointer compare.
 */
let lastPrebakedResponse: Response | null = null

export function consumePrebakedFlag(res: Response): boolean {
  if (res === lastPrebakedResponse) {
    lastPrebakedResponse = null
    return true
  }
  return false
}

function trackPrebaked(res: Response): Response {
  lastPrebakedResponse = res
  return res
}

function jsonInitForStatus(status: number): ResponseInit {
  let init = JSON_INIT_CACHE[status]
  if (init === undefined) {
    init = { status, headers: PREBAKED_JSON_HEADERS }
    JSON_INIT_CACHE[status] = init
  }
  return init
}

/** Branded helper result — carries status so TS can infer response types. */
export interface TypedResponse<S extends number, B> extends Response {
  readonly __hyper?: { status: S; body: B }
}

// 2xx helpers

export function ok<B>(body: B, init?: ResponseInit): TypedResponse<200, B> {
  if (!init) {
    return trackPrebaked(
      body === null || body === undefined
        ? new Response(null, INIT_JSON_200)
        : Response.json(body, INIT_JSON_200),
    ) as TypedResponse<200, B>
  }
  return jsonResponse(200, body, init) as TypedResponse<200, B>
}

export function created<B>(body: B, init?: ResponseInit): TypedResponse<201, B> {
  return jsonResponse(201, body, init) as TypedResponse<201, B>
}

export function accepted<B>(body: B, init?: ResponseInit): TypedResponse<202, B> {
  return jsonResponse(202, body, init) as TypedResponse<202, B>
}

export function noContent(init?: ResponseInit): TypedResponse<204, null> {
  if (!init) {
    return trackPrebaked(new Response(null, INIT_NO_CONTENT_204)) as TypedResponse<204, null>
  }
  const headers = mergeHeadersFromPrebaked(
    PREBAKED_SECURITY_HEADERS,
    DEFAULT_RESPONSE_HEADERS,
    init.headers,
  )
  return trackPrebaked(new Response(null, { ...init, status: 204, headers })) as TypedResponse<
    204,
    null
  >
}

// 3xx helpers

export function redirect(
  location: string,
  status: 301 | 302 | 303 | 307 | 308 = 302,
): TypedResponse<301 | 302 | 303 | 307 | 308, null> {
  return new Response(null, {
    status,
    headers: { location },
  }) as TypedResponse<301 | 302 | 303 | 307 | 308, null>
}

// 4xx error helpers (returned, not thrown)

export function badRequest<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<400, B> {
  return jsonResponse(400, body ?? null, init) as unknown as TypedResponse<400, B>
}

export function unauthorized<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<401, B> {
  return jsonResponse(401, body ?? null, init) as unknown as TypedResponse<401, B>
}

export function forbidden<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<403, B> {
  return jsonResponse(403, body ?? null, init) as unknown as TypedResponse<403, B>
}

export function notFound<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<404, B> {
  return jsonResponse(404, body ?? null, init) as unknown as TypedResponse<404, B>
}

export function conflict<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<409, B> {
  return jsonResponse(409, body ?? null, init) as unknown as TypedResponse<409, B>
}

export function unprocessable<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<422, B> {
  return jsonResponse(422, body ?? null, init) as unknown as TypedResponse<422, B>
}

export function tooManyRequests<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<429, B> {
  return jsonResponse(429, body ?? null, init) as unknown as TypedResponse<429, B>
}

// Body helpers

export function text(body: string, init?: ResponseInit): Response {
  if (!init) {
    return trackPrebaked(new Response(body, INIT_TEXT_200))
  }
  const headers = mergeHeadersFromPrebaked(PREBAKED_TEXT_HEADERS, TEXT_HEADERS_REC, init.headers)
  return trackPrebaked(new Response(body, { ...init, status: init.status ?? 200, headers }))
}

export function html(body: string, init?: ResponseInit): Response {
  if (initHtml200 === null) initHtml200 = { headers: new Headers(HTML_HEADERS_REC) }
  if (!init) {
    return trackPrebaked(new Response(body, initHtml200))
  }
  const headers = mergeHeadersFromPrebaked(
    initHtml200.headers as Headers,
    HTML_HEADERS_REC,
    init.headers,
  )
  return trackPrebaked(new Response(body, { ...init, status: init.status ?? 200, headers }))
}

/** A line break in `id` or `event` would let its contents start new fields or events. */
function sseField(value: string): string {
  return value.replace(/[\r\n\0]/g, "")
}

/** Server-Sent Events response. Pass an AsyncIterable of {data, event?, id?}. */
export function sse(
  source: AsyncIterable<{ data: string; event?: string; id?: string }>,
  init?: ResponseInit,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const ev of source) {
          let chunk = ""
          if (ev.id) chunk += `id: ${sseField(ev.id)}\n`
          if (ev.event) chunk += `event: ${sseField(ev.event)}\n`
          for (const line of ev.data.split(/\r\n|\r|\n/)) chunk += `data: ${line}\n`
          chunk += "\n"
          controller.enqueue(getEncoder().encode(chunk))
        }
      } catch (err) {
        controller.error(err)
        return
      }
      controller.close()
    },
  })
  const headers = mergeHeaders(init?.headers, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    "x-accel-buffering": "no",
  })
  return new Response(stream, { ...init, status: init?.status ?? 200, headers })
}

/** Generic streaming response (AsyncIterable of strings or bytes). */
export function stream(source: AsyncIterable<string | Uint8Array>, init?: ResponseInit): Response {
  const readable = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const chunk of source) {
          controller.enqueue(typeof chunk === "string" ? getEncoder().encode(chunk) : chunk)
        }
      } catch (err) {
        controller.error(err)
        return
      }
      controller.close()
    },
  })
  return new Response(readable, { ...init, status: init?.status ?? 200 })
}

// Internal helpers

export function jsonResponse(status: number, body: unknown, init?: ResponseInit): Response {
  if (!init) {
    const resInit = jsonInitForStatus(status)
    return trackPrebaked(
      body === null || body === undefined
        ? new Response(null, resInit)
        : Response.json(body, resInit),
    )
  }
  const headers = mergeHeadersFromPrebaked(PREBAKED_JSON_HEADERS, JSON_HEADERS_REC, init.headers)
  const mergedInit: ResponseInit = { ...init, status, headers }
  return trackPrebaked(
    body === null || body === undefined
      ? new Response(null, mergedInit)
      : Response.json(body, mergedInit),
  )
}

function mergeHeadersFromPrebaked(
  prebaked: Headers,
  defaults: Readonly<Record<string, string>>,
  input: HeadersInit | undefined,
): Headers {
  if (input === undefined) return new Headers(prebaked)
  if (Array.isArray(input)) {
    const h = mergeHeaders(input, defaults)
    h.delete("server")
    return h
  }
  const h = new Headers(prebaked)
  if (input instanceof Headers) {
    input.forEach((v, k) => {
      if (k !== "server" && k !== "set-cookie") h.set(k, v)
    })
    const sc = input.getSetCookie?.()
    if (sc !== undefined) {
      for (let i = 0; i < sc.length; i++) h.append("set-cookie", sc[i]!)
    }
    return h
  }
  for (const k in input) {
    if (k.length === 6 && (k === "server" || k.toLowerCase() === "server")) continue
    const v = (input as Record<string, string>)[k]
    if (v !== undefined) h.set(k, v)
  }
  return h
}

function mergeHeaders(
  input: HeadersInit | undefined,
  defaults?: Readonly<Record<string, string>>,
): Headers {
  const h = new Headers(input)
  if (defaults) {
    for (const k in defaults) {
      const v = defaults[k]
      if (v !== undefined && !h.has(k)) h.set(k, v)
    }
  }
  return h
}

/**
 * Coerce a handler return into a Response. Rules:
 * - `Response` → passthrough
 * - `string` → 200 text/plain (prebaked)
 * - `null | undefined` → 204 No Content (prebaked)
 * - `Bun.file`-like → zero-copy sendfile passthrough
 * - `ReadableStream` → 200 with stream body
 * - `AsyncIterable` → 200 streamed response
 * - everything else → 200 JSON (prebaked)
 */
const ASYNC_ITER: typeof Symbol.asyncIterator = Symbol.asyncIterator
const OBJECT_PROTO: object = Object.prototype

export function coerce(value: HandlerReturn, withSecurityHeaders = true): Response {
  if (typeof value === "string") {
    return withSecurityHeaders
      ? trackPrebaked(new Response(value, INIT_TEXT_200))
      : new Response(value)
  }
  if (value === undefined || value === null) {
    return withSecurityHeaders
      ? trackPrebaked(new Response(null, INIT_NO_CONTENT_204))
      : new Response(null, INIT_NO_CONTENT_204_MINIMAL)
  }
  if (typeof value === "object") {
    if (Array.isArray(value)) {
      return withSecurityHeaders
        ? trackPrebaked(Response.json(value, INIT_JSON_200))
        : Response.json(value)
    }
    if (Object.getPrototypeOf(value) === OBJECT_PROTO) {
      const o = value as { stream?: unknown; [ASYNC_ITER]?: unknown }
      if (o.stream === undefined && o[ASYNC_ITER] === undefined) {
        return withSecurityHeaders
          ? trackPrebaked(Response.json(value, INIT_JSON_200))
          : Response.json(value)
      }
      if (typeof o.stream === "function") return bunFileToResponse(value as BunFileLike)
      if (typeof o[ASYNC_ITER] === "function") {
        return stream(value as AsyncIterable<string | Uint8Array>)
      }
      return withSecurityHeaders
        ? trackPrebaked(Response.json(value, INIT_JSON_200))
        : Response.json(value)
    }
    if (value instanceof Response) return value
    if (value instanceof ReadableStream) return new Response(value, { status: 200 })
    if (isBunFile(value)) return bunFileToResponse(value)
    if (typeof (value as { [ASYNC_ITER]?: unknown })[ASYNC_ITER] === "function") {
      return stream(value as AsyncIterable<string | Uint8Array>)
    }
  }
  return withSecurityHeaders
    ? trackPrebaked(Response.json(value, INIT_JSON_200))
    : Response.json(value)
}

function isBunFile(v: object): v is BunFileLike {
  return typeof (v as { stream?: unknown }).stream === "function"
}

function bunFileToResponse(file: BunFileLike): Response {
  // Pass real Bun.file() directly so Bun uses zero-copy sendfile and automatic 404/403.
  if (file instanceof Blob) {
    return new Response(file, { status: 200 })
  }
  const headers = new Headers()
  if (file.type) headers.set("content-type", file.type)
  if (typeof file.size === "number") headers.set("content-length", String(file.size))
  return new Response(file.stream(), { status: 200, headers })
}

// Error response projection

export function errorResponse(err: HyperError): Response {
  return jsonResponse(err.status, err.toJSON())
}
