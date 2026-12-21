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
import type { BunFileLike, HandlerReturn } from "./types.ts"

const UTF8_ENCODER = new TextEncoder()

const DEFAULT_SECURITY_HEADERS_REC: Readonly<Record<string, string>> = Object.freeze({
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
})

const JSON_HEADERS_REC: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  ...DEFAULT_SECURITY_HEADERS_REC,
})

const TEXT_HEADERS_REC: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/plain; charset=utf-8",
  ...DEFAULT_SECURITY_HEADERS_REC,
})

const HTML_HEADERS_REC: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  ...DEFAULT_SECURITY_HEADERS_REC,
})

/** Pre-constructed native Rust Headers — cloned natively in ~189ns on Bun 1.5. */
export const PREBAKED_SECURITY_HEADERS: Headers = new Headers(DEFAULT_SECURITY_HEADERS_REC)
export const PREBAKED_JSON_HEADERS: Headers = new Headers(JSON_HEADERS_REC)
export const PREBAKED_TEXT_HEADERS: Headers = new Headers(TEXT_HEADERS_REC)
export const PREBAKED_HTML_HEADERS: Headers = new Headers(HTML_HEADERS_REC)
export const MINIMAL_JSON_HEADERS: Headers = new Headers({
  "content-type": "application/json; charset=utf-8",
})
export const MINIMAL_TEXT_HEADERS: Headers = new Headers({
  "content-type": "text/plain; charset=utf-8",
})

/** Unfrozen 200 ResponseInit templates — omit redundant `status: 200` for faster WebIDL init on Bun 1.5. */
export const INIT_JSON_200: ResponseInit = { headers: PREBAKED_JSON_HEADERS }
const INIT_JSON_201: ResponseInit = { status: 201, headers: PREBAKED_JSON_HEADERS }
const INIT_JSON_202: ResponseInit = { status: 202, headers: PREBAKED_JSON_HEADERS }
const INIT_JSON_400: ResponseInit = { status: 400, headers: PREBAKED_JSON_HEADERS }
const INIT_JSON_401: ResponseInit = { status: 401, headers: PREBAKED_JSON_HEADERS }
const INIT_JSON_403: ResponseInit = { status: 403, headers: PREBAKED_JSON_HEADERS }
const INIT_JSON_404: ResponseInit = { status: 404, headers: PREBAKED_JSON_HEADERS }
const INIT_JSON_409: ResponseInit = { status: 409, headers: PREBAKED_JSON_HEADERS }
const INIT_JSON_422: ResponseInit = { status: 422, headers: PREBAKED_JSON_HEADERS }
const INIT_JSON_429: ResponseInit = { status: 429, headers: PREBAKED_JSON_HEADERS }
export const INIT_TEXT_200: ResponseInit = { headers: PREBAKED_TEXT_HEADERS }
const INIT_HTML_200: ResponseInit = { headers: PREBAKED_HTML_HEADERS }
export const INIT_NO_CONTENT_204: ResponseInit = {
  status: 204,
  headers: PREBAKED_SECURITY_HEADERS,
}
export const INIT_NO_CONTENT_204_MINIMAL: ResponseInit = { status: 204 }
export const INIT_JSON_200_MINIMAL: ResponseInit = { headers: MINIMAL_JSON_HEADERS }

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
  switch (status) {
    case 200:
      return INIT_JSON_200
    case 201:
      return INIT_JSON_201
    case 202:
      return INIT_JSON_202
    case 400:
      return INIT_JSON_400
    case 401:
      return INIT_JSON_401
    case 403:
      return INIT_JSON_403
    case 404:
      return INIT_JSON_404
    case 409:
      return INIT_JSON_409
    case 422:
      return INIT_JSON_422
    case 429:
      return INIT_JSON_429
    default:
      return { status, headers: PREBAKED_JSON_HEADERS }
  }
}

/** Branded helper result — carries status so TS can infer response types. */
export interface TypedResponse<S extends number, B> extends Response {
  readonly __hyper?: { status: S; body: B }
}

// --- 2xx ------------------------------------------------------------------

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
  if (!init) {
    return trackPrebaked(
      body === null || body === undefined
        ? new Response(null, INIT_JSON_201)
        : Response.json(body, INIT_JSON_201),
    ) as TypedResponse<201, B>
  }
  return jsonResponse(201, body, init) as TypedResponse<201, B>
}

export function accepted<B>(body: B, init?: ResponseInit): TypedResponse<202, B> {
  return jsonResponse(202, body, init) as TypedResponse<202, B>
}

export function noContent(init?: ResponseInit): TypedResponse<204, null> {
  if (!init) {
    return trackPrebaked(new Response(null, INIT_NO_CONTENT_204)) as TypedResponse<204, null>
  }
  const headers = mergeHeaders(init.headers, DEFAULT_SECURITY_HEADERS_REC)
  return new Response(null, { ...init, status: 204, headers }) as TypedResponse<204, null>
}

// --- 3xx ------------------------------------------------------------------

export function redirect(
  location: string,
  status: 301 | 302 | 303 | 307 | 308 = 302,
): TypedResponse<301 | 302 | 303 | 307 | 308, null> {
  return new Response(null, {
    status,
    headers: { location },
  }) as TypedResponse<301 | 302 | 303 | 307 | 308, null>
}

// --- 4xx error helpers (returned, not thrown) ----------------------------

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

// --- Body helpers ---------------------------------------------------------

export function text(body: string, init?: ResponseInit): Response {
  if (!init) {
    return trackPrebaked(new Response(body, INIT_TEXT_200))
  }
  const headers = mergeHeaders(init.headers, TEXT_HEADERS_REC)
  return new Response(body, { ...init, status: init.status ?? 200, headers })
}

export function html(body: string, init?: ResponseInit): Response {
  if (!init) {
    return trackPrebaked(new Response(body, INIT_HTML_200))
  }
  const headers = mergeHeaders(init.headers, HTML_HEADERS_REC)
  return new Response(body, { ...init, status: init.status ?? 200, headers })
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
          if (ev.id) chunk += `id: ${ev.id}\n`
          if (ev.event) chunk += `event: ${ev.event}\n`
          for (const line of ev.data.split("\n")) chunk += `data: ${line}\n`
          chunk += "\n"
          controller.enqueue(UTF8_ENCODER.encode(chunk))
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
          controller.enqueue(typeof chunk === "string" ? UTF8_ENCODER.encode(chunk) : chunk)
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

// --- Internal -------------------------------------------------------------

export function jsonResponse(status: number, body: unknown, init?: ResponseInit): Response {
  if (!init) {
    const resInit = jsonInitForStatus(status)
    return trackPrebaked(
      body === null || body === undefined
        ? new Response(null, resInit)
        : Response.json(body, resInit),
    )
  }
  const payload = body === null || body === undefined ? null : JSON.stringify(body)
  const headers = mergeHeaders(init.headers, JSON_HEADERS_REC)
  return new Response(payload, { ...init, status, headers })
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
    const ctor = value.constructor
    if (ctor === Array) {
      return withSecurityHeaders
        ? trackPrebaked(Response.json(value, INIT_JSON_200))
        : Response.json(value)
    }
    if (ctor === Object) {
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

/**
 * Single-pass minimal-security coercion (no prebaked tracking, skips
 * `instanceof Response`/`ReadableStream` for plain objects and arrays).
 */
export function coerceMinimal(value: HandlerReturn): Response {
  if (typeof value === "string") return new Response(value)
  if (value === undefined || value === null) {
    return new Response(null, INIT_NO_CONTENT_204_MINIMAL)
  }
  if (typeof value === "object") {
    const ctor = value.constructor
    if (ctor === Array) return Response.json(value)
    if (ctor === Object) {
      const o = value as { stream?: unknown; [ASYNC_ITER]?: unknown }
      if (o.stream === undefined && o[ASYNC_ITER] === undefined) {
        return Response.json(value)
      }
      if (typeof o.stream === "function") return bunFileToResponse(value as BunFileLike)
      if (typeof o[ASYNC_ITER] === "function") {
        return stream(value as AsyncIterable<string | Uint8Array>)
      }
      return Response.json(value)
    }
    if (value instanceof Response) return value
    if (value instanceof ReadableStream) return new Response(value, { status: 200 })
    if (isBunFile(value)) return bunFileToResponse(value)
    if (typeof (value as { [ASYNC_ITER]?: unknown })[ASYNC_ITER] === "function") {
      return stream(value as AsyncIterable<string | Uint8Array>)
    }
  }
  return Response.json(value)
}

/**
 * Direct coercion for hot paths where the caller already knows no
 * `finalizeSlow` header-patching is required for newly-baked responses
 * (`!https && routeOverrides === null && !mayMutateHeaders`).
 * Returns `null` when `value` is a pre-existing `Response` / stream / file
 * that still needs `finalizeSlow`.
 */
export function coercePrebakedDirect(value: HandlerReturn): Response | null {
  if (typeof value === "string") return new Response(value, INIT_TEXT_200)
  if (value === undefined || value === null) return new Response(null, INIT_NO_CONTENT_204)
  if (typeof value === "object") {
    const ctor = value.constructor
    if (ctor === Array) return Response.json(value, INIT_JSON_200)
    if (ctor === Object) {
      const o = value as { stream?: unknown; [ASYNC_ITER]?: unknown }
      if (o.stream === undefined && o[ASYNC_ITER] === undefined) {
        return Response.json(value, INIT_JSON_200)
      }
      if (typeof o.stream === "function" || typeof o[ASYNC_ITER] === "function") {
        return null
      }
      return Response.json(value, INIT_JSON_200)
    }
    if (value instanceof Response) return null
    if (value instanceof ReadableStream) return null
    if (isBunFile(value)) return null
    if (typeof (value as { [ASYNC_ITER]?: unknown })[ASYNC_ITER] === "function") {
      return null
    }
  }
  return Response.json(value, INIT_JSON_200)
}

function isBunFile(v: object): v is BunFileLike {
  return typeof (v as { stream?: unknown }).stream === "function"
}

function bunFileToResponse(file: BunFileLike): Response {
  // Pass real Bun.file() (which extends Blob) directly to `new Response(file)`
  // so Bun uses kernel zero-copy `sendfile` and Bun 1.5's automatic 404/403.
  if (file instanceof Blob) {
    return new Response(file, { status: 200 })
  }
  const headers = new Headers()
  if (file.type) headers.set("content-type", file.type)
  if (typeof file.size === "number") headers.set("content-length", String(file.size))
  return new Response(file.stream(), { status: 200, headers })
}

// Error response projection ------------------------------------------------

export function errorResponse(err: HyperError): Response {
  return jsonResponse(err.status, err.toJSON())
}
