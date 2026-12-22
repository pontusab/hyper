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

import { HyperError } from "./error.ts"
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
  if (!init && body !== null && body !== undefined) {
    return trackPrebaked(Response.json(body, INIT_JSON_200)) as TypedResponse<200, B>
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
  if (/[\r\n\0]/.test(location)) {
    throw new HyperError({
      status: 400,
      code: "invalid_redirect",
      message: "Redirect location must not contain control characters.",
      why: "CR, LF, or NUL bytes in Location headers enable HTTP response splitting / header injection.",
      fix: "Validate redirect targets against an allow-list and strip line breaks before calling redirect().",
    })
  }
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

export interface SseEvent {
  readonly data: string
  readonly event?: string
  /** Sent back by the browser as `Last-Event-ID` when it reconnects. */
  readonly id?: string
  /** How long the browser waits before reconnecting, in milliseconds. */
  readonly retry?: number
}

export interface SseInit extends ResponseInit {
  /**
   * How often to send a comment while there's nothing else to send, so that Bun's `idleTimeout`
   * (10 s by default) and proxies don't close the connection. `0` turns it off. Default: 5000.
   */
  readonly keepAliveMs?: number
}

/** Server-Sent Events response. Pass an AsyncIterable of {data, event?, id?, retry?}. */
export function sse(source: AsyncIterable<SseEvent>, init: SseInit = {}): Response {
  const { keepAliveMs = 5_000, ...rest } = init
  const encode = (ev: SseEvent): Uint8Array => {
    let chunk = ""
    if (ev.retry !== undefined && Number.isFinite(ev.retry))
      chunk += `retry: ${Math.max(0, Math.trunc(ev.retry))}\n`
    if (ev.id) chunk += `id: ${sseField(ev.id)}\n`
    if (ev.event) chunk += `event: ${sseField(ev.event)}\n`
    for (const line of ev.data.split(/\r\n|\r|\n/)) chunk += `data: ${line}\n`
    return getEncoder().encode(`${chunk}\n`)
  }
  const ping =
    keepAliveMs > 0 ? { ms: keepAliveMs, bytes: getEncoder().encode(": ping\n\n") } : null
  const stream = pullFrom(source, encode, ping)
  const headers = mergeHeaders(rest.headers, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    "x-accel-buffering": "no",
  })
  return new Response(stream, { ...rest, status: rest.status ?? 200, headers })
}

/** Generic streaming response (AsyncIterable of strings or bytes). */
export function stream(source: AsyncIterable<string | Uint8Array>, init?: ResponseInit): Response {
  const readable = pullFrom(source, (chunk) =>
    typeof chunk === "string" ? getEncoder().encode(chunk) : chunk,
  )
  return new Response(readable, { ...init, status: init?.status ?? 200 })
}

/** Bytes to have ready before the client asks, so that small chunks don't each wait their turn. */
const READ_AHEAD = 1024

/** Reads the source about as fast as the client does, and stops it when the client leaves. */
function pullFrom<T>(
  source: AsyncIterable<T>,
  encode: (value: T) => Uint8Array,
  ping: { readonly ms: number; readonly bytes: Uint8Array } | null = null,
): ReadableStream<Uint8Array> {
  const it = source[Symbol.asyncIterator]()
  let cancelled = false
  let waiting = false
  let failure: { readonly error: unknown } | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  const stopPing = (): void => {
    if (timer !== null) clearInterval(timer)
    timer = null
  }
  // One timer covers many events, since starting one for each costs more than sending it. It
  // stops at the first tick that finds nobody waiting, so an abandoned stream doesn't keep it.
  const startPing = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    if (ping === null || timer !== null) return
    timer = setInterval(() => {
      if (!waiting) stopPing()
      // A client that hasn't read what's there yet doesn't need a comment on top.
      else if (controller.desiredSize === READ_AHEAD) controller.enqueue(ping.bytes)
    }, ping.ms)
  }
  // Not awaited: a generator only sees `return()` once its current `await` settles.
  const stop = (): void => {
    void Promise.resolve(it.return?.()).catch(() => {})
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        do {
          if (failure !== null) {
            // Failing a stream drops what the client hasn't read, so let it read that first.
            if (controller.desiredSize !== READ_AHEAD) return
            throw failure.error
          }
          startPing(controller)
          let step: IteratorResult<T>
          waiting = true
          try {
            step = await it.next()
          } catch (error) {
            stopPing()
            failure = { error }
            continue
          } finally {
            waiting = false
          }
          if (cancelled) return
          if (step.done) {
            stopPing()
            controller.close()
            return
          }
          let bytes: Uint8Array
          try {
            bytes = encode(step.value)
          } catch (error) {
            stopPing()
            stop()
            failure = { error }
            continue
          }
          controller.enqueue(bytes)
        } while ((controller.desiredSize ?? 0) > 0)
      },
      cancel() {
        cancelled = true
        stopPing()
        stop()
      },
    },
    { highWaterMark: READ_AHEAD, size: (chunk) => chunk!.byteLength },
  )
}

// Internal helpers

export function jsonResponse(status: number, body: unknown, init?: ResponseInit): Response {
  // Calling an empty body JSON makes clients fail on parsing it, and lose the status.
  if (body === null || body === undefined) {
    const headers = mergeHeadersFromPrebaked(
      PREBAKED_SECURITY_HEADERS,
      DEFAULT_RESPONSE_HEADERS,
      init?.headers,
    )
    return trackPrebaked(new Response(null, { ...init, status, headers }))
  }
  if (!init) {
    const resInit = jsonInitForStatus(status)
    return trackPrebaked(Response.json(body, resInit))
  }
  const headers = mergeHeadersFromPrebaked(PREBAKED_JSON_HEADERS, JSON_HEADERS_REC, init.headers)
  const mergedInit: ResponseInit = { ...init, status, headers }
  return trackPrebaked(Response.json(body, mergedInit))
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
