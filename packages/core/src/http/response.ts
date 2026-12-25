/**
 * Typed HTTP response helpers, lazy prebaked header templates, and `coerce()`.
 *
 * Prebaked `Headers` / `ResponseInit` templates materialize lazily so minimal-security
 * apps allocate zero `Headers` at startup, while secure-by-default apps reuse native
 * header templates on the hot path.
 */

import { DEFAULT_RESPONSE_HEADERS } from "../security/defaults.ts"
import { HyperError } from "../security/error.ts"
import type { BunFileLike, HandlerReturn } from "../types.ts"

let utf8Encoder: TextEncoder | null = null
const encodeUtf8 = (s: string): Uint8Array => (utf8Encoder ??= new TextEncoder()).encode(s)

let secHeaders: Headers | null = null
let jsonHeaders: Headers | null = null
let textHeaders: Headers | null = null
let htmlInit200: ResponseInit | null = null
let json200: ResponseInit | null = null
let text200: ResponseInit | null = null
let noContent204: ResponseInit | null = null
const jsonInitCache: Record<number, ResponseInit> = {}

export const INIT_NO_CONTENT_204_MINIMAL: ResponseInit = { status: 204 }
export const INIT_404_MINIMAL: ResponseInit = { status: 404 }

function prebakedSecHeaders(): Headers {
  return (secHeaders ??= new Headers(DEFAULT_RESPONSE_HEADERS))
}

const prebakedTyped = (ct: string): Headers => {
  const h = new Headers(DEFAULT_RESPONSE_HEADERS)
  h.set("content-type", ct)
  return h
}

export function prebakedJsonHeaders(): Headers {
  return (jsonHeaders ??= prebakedTyped("application/json; charset=utf-8"))
}

export function prebakedTextHeaders(): Headers {
  return (textHeaders ??= prebakedTyped("text/plain; charset=utf-8"))
}

export function initJson200(): ResponseInit {
  return (json200 ??= { headers: prebakedJsonHeaders() })
}

export function initText200(): ResponseInit {
  return (text200 ??= { headers: prebakedTextHeaders() })
}

export function initNoContent204(): ResponseInit {
  return (noContent204 ??= { status: 204, headers: prebakedSecHeaders() })
}

export function jsonInitForStatus(status: number): ResponseInit {
  return status === 200
    ? initJson200()
    : (jsonInitCache[status] ??= { status, headers: prebakedJsonHeaders() })
}

// Single-slot pointer cache lets `finalizeFast()` skip header re-application on
// freshly prebaked responses without mutating native `Response` instances.
let lastPrebakedResponse: Response | null = null

export function consumePrebakedFlag(res: Response): boolean {
  if (res === lastPrebakedResponse) {
    lastPrebakedResponse = null
    return true
  }
  return false
}

function trackPrebaked<R extends Response>(res: R): R {
  lastPrebakedResponse = res
  return res
}

/** Branded `Response` carrying compile-time HTTP status and payload type. */
export interface TypedResponse<S extends number, B> extends Response {
  readonly __hyper?: { readonly status: S; readonly body: B }
}

export function ok<B>(body: B, init?: ResponseInit): TypedResponse<200, B> {
  if (!init && body !== null && body !== undefined) {
    return trackPrebaked(Response.json(body, initJson200()))
  }
  return jsonResponse<200, B>(200, body, init)
}

export function created<B>(body: B, init?: ResponseInit): TypedResponse<201, B> {
  return jsonResponse<201, B>(201, body, init)
}

export function accepted<B>(body: B, init?: ResponseInit): TypedResponse<202, B> {
  return jsonResponse<202, B>(202, body, init)
}

export function noContent(init?: ResponseInit): TypedResponse<204, null> {
  if (!init) return trackPrebaked(new Response(null, initNoContent204()))
  const headers = mergeHeadersFromPrebaked(prebakedSecHeaders(), init.headers)
  return trackPrebaked(new Response(null, { ...init, status: 204, headers }))
}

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
  return new Response(null, { status, headers: { location } })
}

export function badRequest<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<400, B> {
  return jsonResponse<400, B>(400, body ?? null, init)
}

export function unauthorized<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<401, B> {
  return jsonResponse<401, B>(401, body ?? null, init)
}

export function forbidden<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<403, B> {
  return jsonResponse<403, B>(403, body ?? null, init)
}

export function notFound<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<404, B> {
  return jsonResponse<404, B>(404, body ?? null, init)
}

export function conflict<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<409, B> {
  return jsonResponse<409, B>(409, body ?? null, init)
}

export function unprocessable<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<422, B> {
  return jsonResponse<422, B>(422, body ?? null, init)
}

export function tooManyRequests<B extends { code?: string } | undefined = undefined>(
  body?: B,
  init?: ResponseInit,
): TypedResponse<429, B> {
  return jsonResponse<429, B>(429, body ?? null, init)
}

export function text(body: string, init?: ResponseInit): Response {
  if (!init) return trackPrebaked(new Response(body, initText200()))
  const headers = mergeHeadersFromPrebaked(prebakedTextHeaders(), init.headers)
  return trackPrebaked(new Response(body, { ...init, status: init.status ?? 200, headers }))
}

export function html(body: string, init?: ResponseInit): Response {
  if (htmlInit200 === null) {
    const h = new Headers(DEFAULT_RESPONSE_HEADERS)
    h.set("content-type", "text/html; charset=utf-8")
    htmlInit200 = { headers: h }
  }
  if (!init) return trackPrebaked(new Response(body, htmlInit200))
  const headers = mergeHeadersFromPrebaked(htmlInit200.headers as Headers, init.headers)
  return trackPrebaked(new Response(body, { ...init, status: init.status ?? 200, headers }))
}

export interface SseEvent {
  readonly data: string
  readonly event?: string
  /** Reconnection cursor sent back by the browser as `Last-Event-ID`. */
  readonly id?: string
  /** Browser reconnect delay in milliseconds. */
  readonly retry?: number
}

export interface SseInit extends ResponseInit {
  /** Keep-alive comment interval in ms to prevent proxy/`idleTimeout` closes (`0` disables). Default: `5_000`. */
  readonly keepAliveMs?: number
}

const READ_AHEAD = 1024

/** Build a Server-Sent Events (`text/event-stream`) response with backpressure and keep-alive pings. */
export function sse(source: AsyncIterable<SseEvent>, init: SseInit = {}): Response {
  const { keepAliveMs = 5_000, ...rest } = init
  const strip = (s: string): string => s.replace(/[\r\n\0]/g, "")
  const encode = (ev: SseEvent): Uint8Array => {
    let chunk = ""
    if (ev.retry !== undefined && Number.isFinite(ev.retry)) {
      chunk += `retry: ${Math.max(0, Math.trunc(ev.retry))}\n`
    }
    if (ev.id) chunk += `id: ${strip(ev.id)}\n`
    if (ev.event) chunk += `event: ${strip(ev.event)}\n`
    for (const line of ev.data.split(/\r\n|\r|\n/)) chunk += `data: ${line}\n`
    return encodeUtf8(`${chunk}\n`)
  }
  const ping = keepAliveMs > 0 ? { ms: keepAliveMs, bytes: encodeUtf8(": ping\n\n") } : null
  const readable = pullFrom(source, encode, ping)
  const headers = new Headers(rest.headers)
  if (!headers.has("content-type")) headers.set("content-type", "text/event-stream")
  if (!headers.has("cache-control")) headers.set("cache-control", "no-cache, no-transform")
  if (!headers.has("x-accel-buffering")) headers.set("x-accel-buffering", "no")
  return new Response(readable, { ...rest, status: rest.status ?? 200, headers })
}

/** Build a streaming HTTP response from an `AsyncIterable` of strings or byte chunks. */
export function stream(source: AsyncIterable<string | Uint8Array>, init?: ResponseInit): Response {
  const encode = (chunk: string | Uint8Array): Uint8Array =>
    typeof chunk === "string" ? encodeUtf8(chunk) : chunk
  return new Response(pullFrom(source, encode, null), { ...init, status: init?.status ?? 200 })
}

function pullFrom<T>(
  source: AsyncIterable<T>,
  encode: (value: T) => Uint8Array,
  ping: { readonly ms: number; readonly bytes: Uint8Array } | null,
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
  const stop = (): void => {
    void Promise.resolve(it.return?.()).catch(() => {})
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        do {
          if (failure !== null) {
            if (controller.desiredSize !== READ_AHEAD) return
            throw failure.error
          }
          if (ping && timer === null) {
            timer = setInterval(() => {
              if (!waiting) stopPing()
              else if (controller.desiredSize === READ_AHEAD) controller.enqueue(ping.bytes)
            }, ping.ms)
          }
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
    { highWaterMark: READ_AHEAD, size: (chunk) => chunk?.byteLength ?? 0 },
  )
}

export function jsonResponse<S extends number = number, B = unknown>(
  status: S,
  body: unknown,
  init?: ResponseInit,
): TypedResponse<S, B> {
  if (body === null || body === undefined) {
    const headers = mergeHeadersFromPrebaked(prebakedSecHeaders(), init?.headers)
    return trackPrebaked(new Response(null, { ...init, status, headers }))
  }
  if (!init) return trackPrebaked(Response.json(body, jsonInitForStatus(status)))
  const headers = mergeHeadersFromPrebaked(prebakedJsonHeaders(), init.headers)
  return trackPrebaked(Response.json(body, { ...init, status, headers }))
}

/** Copy headers from `from` into `to`, stripping `server` and preserving multi-value `Set-Cookie`. */
export function copyHeadersSafe(from: Headers, to: Headers): void {
  from.forEach((v, k) => {
    if (k !== "server" && k !== "set-cookie") to.set(k, v)
  })
  if (from.has("set-cookie")) {
    const sc = from.getSetCookie?.()
    if (sc !== undefined) {
      for (let i = 0; i < sc.length; i++) to.append("set-cookie", sc[i]!)
    }
  }
}

function mergeHeadersFromPrebaked(prebaked: Headers, input: HeadersInit | undefined): Headers {
  const h = new Headers(prebaked)
  if (input === undefined) return h
  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i++) {
      const pair = input[i]!
      const k = pair[0]
      if (k.length === 6 && k.toLowerCase() === "server") continue
      if (k.toLowerCase() === "set-cookie") h.append(k, pair[1])
      else h.set(k, pair[1])
    }
    return h
  }
  if (input instanceof Headers) {
    copyHeadersSafe(input, h)
    return h
  }
  for (const k in input) {
    if (!Object.hasOwn(input, k)) continue
    const lower = k.toLowerCase()
    if (lower === "server") continue
    const v = (input as Record<string, string>)[k]
    if (v === undefined) continue
    if (lower === "set-cookie") h.append(lower, v)
    else h.set(k, v)
  }
  return h
}

const OBJECT_PROTO: object = Object.prototype

/** True when `out` is a plain object literal with no promise or file-stream duck-typing. */
export function isPlainJsonObject(out: object): boolean {
  if (Object.getPrototypeOf(out) !== OBJECT_PROTO) return false
  const o = out as { then?: unknown; stream?: unknown }
  return o.then === undefined && o.stream === undefined
}

/** Coerce a handler return value into an HTTP `Response`. */
export function coerce(value: HandlerReturn, withSecurityHeaders = true): Response {
  if (typeof value === "string") {
    return withSecurityHeaders
      ? trackPrebaked(new Response(value, initText200()))
      : new Response(value)
  }
  if (value === undefined || value === null) {
    return withSecurityHeaders
      ? trackPrebaked(new Response(null, initNoContent204()))
      : new Response(null, INIT_NO_CONTENT_204_MINIMAL)
  }
  if (typeof value === "object") {
    if (value instanceof Response) return value
    if (!Array.isArray(value) && !isPlainJsonObject(value)) {
      if (value instanceof ReadableStream) return new Response(value, { status: 200 })
      if (typeof (value as { stream?: unknown }).stream === "function") {
        const file = value as BunFileLike
        if (file instanceof Blob) return new Response(file, { status: 200 })
        const headers = new Headers()
        if (file.type) headers.set("content-type", file.type)
        if (typeof file.size === "number") headers.set("content-length", String(file.size))
        return new Response(file.stream(), { status: 200, headers })
      }
    }
  }
  return withSecurityHeaders
    ? trackPrebaked(Response.json(value, initJson200()))
    : Response.json(value)
}

export function errorResponse(err: HyperError): Response {
  return trackPrebaked(Response.json(err.toJSON(), jsonInitForStatus(err.status)))
}
