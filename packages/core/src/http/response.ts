/**
 * Typed HTTP response helpers, lazy prebaked header templates, and `coerce()`.
 *
 * Prebaked templates carry only `content-type`. Security headers are app policy,
 * applied once by `finalize()` when `security.headers` is enabled, so helpers stay
 * neutral and a headers-off app never allocates or strips them.
 */

import { makeJsonResponse, makeTextResponse } from "@hyper/core/platform"
import { DEFAULT_RESPONSE_HEADERS, HSTS_HEADER_VALUE } from "../security/defaults.ts"
import { HyperError } from "../security/error.ts"
import type { BunFileLike, HandlerReturn } from "../types.ts"

let utf8Encoder: TextEncoder | null = null
const encodeUtf8 = (s: string): Uint8Array => (utf8Encoder ??= new TextEncoder()).encode(s)

const CT_JSON = "application/json; charset=utf-8"
const CT_TEXT = "text/plain; charset=utf-8"

let htmlHeaders: Headers | null = null
let html200: ResponseInit | null = null
// Bitmask slots: bit 0 = text (0=json, 1=text), bit 1 = secure headers, bit 2 = HSTS.
const headerSlots: (Headers | undefined)[] = []
const init200Slots: (ResponseInit | undefined)[] = []
const jsonStatusCaches: Record<number, ResponseInit>[] = [{}, {}, {}]
const emptyInitCache: Record<number, ResponseInit> = {}

export const INIT_NO_CONTENT_204_MINIMAL: ResponseInit = { status: 204 }

const prebakedTyped = (ct: string): Headers => new Headers({ "content-type": ct })

const emptyInitForStatus = (status: number): ResponseInit =>
  status === 204 ? INIT_NO_CONTENT_204_MINIMAL : (emptyInitCache[status] ??= { status })

function getPrebakedHeaders(isText: boolean, secure: boolean, hsts: boolean): Headers {
  const slot = (isText ? 1 : 0) | (secure ? 2 : 0) | (secure && hsts ? 4 : 0)
  return (headerSlots[slot] ??= secure
    ? new Headers(
        hsts
          ? {
              "content-type": isText ? CT_TEXT : CT_JSON,
              ...DEFAULT_RESPONSE_HEADERS,
              "strict-transport-security": HSTS_HEADER_VALUE,
            }
          : { "content-type": isText ? CT_TEXT : CT_JSON, ...DEFAULT_RESPONSE_HEADERS },
      )
    : prebakedTyped(isText ? CT_TEXT : CT_JSON))
}

function getInit200(isText: boolean, secure: boolean, hsts: boolean): ResponseInit {
  const slot = (isText ? 1 : 0) | (secure ? 2 : 0) | (secure && hsts ? 4 : 0)
  return (init200Slots[slot] ??= { headers: getPrebakedHeaders(isText, secure, hsts) })
}

export const prebakedJsonHeaders = (): Headers => getPrebakedHeaders(false, false, false)
export const prebakedTextHeaders = (): Headers => getPrebakedHeaders(true, false, false)
export const prebakedSecureJsonHeaders = (hsts: boolean): Headers =>
  getPrebakedHeaders(false, true, hsts)
export const prebakedSecureTextHeaders = (hsts: boolean): Headers =>
  getPrebakedHeaders(true, true, hsts)

export const initJson200 = (): ResponseInit => getInit200(false, false, false)
export const initText200 = (): ResponseInit => getInit200(true, false, false)
export const initSecureJson200 = (hsts: boolean): ResponseInit => getInit200(false, true, hsts)
export const initSecureText200 = (hsts: boolean): ResponseInit => getInit200(true, true, hsts)

export function jsonInitForStatus(status: number): ResponseInit {
  return status === 200
    ? initJson200()
    : (jsonStatusCaches[0]![status] ??= { status, headers: prebakedJsonHeaders() })
}

export function secureJsonInitForStatus(status: number, hsts: boolean): ResponseInit {
  if (status === 200) return initSecureJson200(hsts)
  const cache = jsonStatusCaches[hsts ? 2 : 1]!
  return (cache[status] ??= { status, headers: prebakedSecureJsonHeaders(hsts) })
}

/** Branded `Response` carrying compile-time HTTP status and payload type. */
export interface TypedResponse<S extends number, B> extends Response {
  readonly __hyper?: { readonly status: S; readonly body: B }
}

export function ok<B>(body: B, init?: ResponseInit): TypedResponse<200, B> {
  if (!init && body !== null && body !== undefined) {
    return makeJsonResponse(body, initJson200(), true) as TypedResponse<200, B>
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
  if (!init) return new Response(null, INIT_NO_CONTENT_204_MINIMAL)
  if (init.headers === undefined) return new Response(null, { ...init, status: 204 })
  const headers = mergeHeadersFromPrebaked(new Headers(), init.headers)
  return new Response(null, { ...init, status: 204, headers })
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
  if (!init) return makeTextResponse(body, initText200())
  if (init.headers === undefined) {
    return makeTextResponse(body, {
      ...init,
      status: init.status ?? 200,
      headers: prebakedTextHeaders(),
    })
  }
  const headers = mergeHeadersFromPrebaked(prebakedTextHeaders(), init.headers)
  return makeTextResponse(body, { ...init, status: init.status ?? 200, headers })
}

export function html(body: string, init?: ResponseInit): Response {
  htmlHeaders ??= new Headers({ "content-type": "text/html; charset=utf-8" })
  if (!init) return makeTextResponse(body, (html200 ??= { headers: htmlHeaders }))
  if (init.headers === undefined) {
    return makeTextResponse(body, { ...init, status: init.status ?? 200, headers: htmlHeaders })
  }
  const headers = mergeHeadersFromPrebaked(htmlHeaders, init.headers)
  return makeTextResponse(body, { ...init, status: init.status ?? 200, headers })
}

export interface SseEvent<T = string> {
  readonly data: T
  readonly event?: string
  /** Reconnection cursor sent back by the browser as `Last-Event-ID`. */
  readonly id?: string
  /** Browser reconnect delay in milliseconds. */
  readonly retry?: number
}

declare const SSE_BRAND: unique symbol

/** Branded `Response` carrying compile-time SSE event payload and encoding format. */
export interface SseResponse<
  E extends SseEvent<unknown> = SseEvent<string>,
  Format extends "text" | "json" = "text",
> extends Response {
  readonly [SSE_BRAND]: { readonly event: E; readonly format: Format }
}

export interface SseInit extends ResponseInit {
  /** Keep-alive comment interval in ms to prevent proxy/`idleTimeout` closes (`0` disables). Default: `5_000`. */
  readonly keepAliveMs?: number
}

const READ_AHEAD = 1024

function buildSseResponse<E extends SseEvent<unknown>>(
  source: AsyncIterable<E>,
  init: SseInit,
  encodeData: (data: E["data"]) => string,
  jsonEncoding: boolean,
): Response {
  const { keepAliveMs = 5_000, ...rest } = init
  const strip = (s: string): string => s.replace(/[\r\n\0]/g, "")
  const encode = (ev: E): Uint8Array => {
    let chunk = ""
    if (ev.retry !== undefined && Number.isFinite(ev.retry)) {
      chunk += `retry: ${Math.max(0, Math.trunc(ev.retry))}\n`
    }
    if (ev.id) chunk += `id: ${strip(ev.id)}\n`
    if (ev.event) chunk += `event: ${strip(ev.event)}\n`
    for (const line of encodeData(ev.data).split(/\r\n|\r|\n/)) chunk += `data: ${line}\n`
    return encodeUtf8(`${chunk}\n`)
  }
  const ping = keepAliveMs > 0 ? { ms: keepAliveMs, bytes: encodeUtf8(": ping\n\n") } : null
  const readable = pullFrom(source, encode, ping)
  const headers = new Headers(rest.headers)
  if (!headers.has("content-type")) headers.set("content-type", "text/event-stream")
  if (!headers.has("cache-control")) headers.set("cache-control", "no-cache, no-transform")
  if (!headers.has("x-accel-buffering")) headers.set("x-accel-buffering", "no")
  if (jsonEncoding) headers.set("x-hyper-sse-encoding", "json")
  return new Response(readable, { ...rest, status: rest.status ?? 200, headers })
}

/** Build a Server-Sent Events (`text/event-stream`) response with backpressure and keep-alive pings. */
export function sse<E extends SseEvent<string> = SseEvent<string>>(
  source: AsyncIterable<E>,
  init: SseInit = {},
): SseResponse<E, "text"> {
  return buildSseResponse(source, init, (data) => data, false) as SseResponse<E, "text">
}

/**
 * Build a JSON-encoded Server-Sent Events response (`x-hyper-sse-encoding: json`).
 * Serializes each `event.data` with `JSON.stringify()` so `createRpcClient` decodes typed payloads deterministically.
 */
export function sseJson<E extends SseEvent<unknown>>(
  source: AsyncIterable<E>,
  init: SseInit = {},
): SseResponse<E, "json"> {
  return buildSseResponse(
    source,
    init,
    (data) => JSON.stringify(data) ?? "null",
    true,
  ) as SseResponse<E, "json">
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
    if (!init) return new Response(null, emptyInitForStatus(status))
    if (init.headers === undefined) return new Response(null, { ...init, status })
    const headers = mergeHeadersFromPrebaked(new Headers(), init.headers)
    return new Response(null, { ...init, status, headers })
  }
  if (!init) {
    return status === 200
      ? (makeJsonResponse(body, initJson200(), true) as TypedResponse<S, B>)
      : (makeJsonResponse(body, jsonInitForStatus(status)) as TypedResponse<S, B>)
  }
  if (init.headers === undefined) {
    return makeJsonResponse(body, {
      ...init,
      status,
      headers: prebakedJsonHeaders(),
    }) as TypedResponse<S, B>
  }
  const headers = mergeHeadersFromPrebaked(prebakedJsonHeaders(), init.headers)
  return makeJsonResponse(body, { ...init, status, headers }) as TypedResponse<S, B>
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
      if (k.length === 10 && k.toLowerCase() === "set-cookie") h.append(k, pair[1])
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
    if (k.length === 6 && k.toLowerCase() === "server") continue
    const v = (input as Record<string, string>)[k]
    if (v === undefined) continue
    if (k.length === 10 && k.toLowerCase() === "set-cookie") h.append("set-cookie", v)
    else h.set(k, v)
  }
  return h
}

const OBJECT_PROTO: object = Object.prototype
const ARRAY_PROTO: object = Array.prototype

/** True when `out` is a plain object or array with no promise or file-stream duck-typing. */
export function isPlainJsonValue(out: object): boolean {
  const proto = Object.getPrototypeOf(out)
  if (proto !== OBJECT_PROTO && proto !== ARRAY_PROTO) return false
  const o = out as { then?: unknown; stream?: unknown }
  return o.then === undefined && o.stream === undefined
}

/** Coerce a handler return value into an HTTP `Response`. */
export function coerce(value: HandlerReturn): Response {
  if (typeof value === "string") {
    return makeTextResponse(value, initText200())
  }
  if (value === undefined || value === null) {
    return new Response(null, INIT_NO_CONTENT_204_MINIMAL)
  }
  if (typeof value === "object") {
    if (value instanceof Response) return value
    if (!isPlainJsonValue(value)) {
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
  return makeJsonResponse(value, initJson200(), true)
}

export function errorResponse(err: HyperError): Response {
  return makeJsonResponse(err.toJSON(), jsonInitForStatus(err.status))
}
