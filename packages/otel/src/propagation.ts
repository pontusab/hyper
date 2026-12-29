/**
 * W3C trace context: joins the caller's trace, and passes this one on to services
 * the handler calls.
 */

import { originalRequest } from "@hyper/core"

export interface SpanContextLike {
  readonly traceId: string
  readonly spanId: string
  readonly traceFlags: number
  readonly traceState?: { serialize(): string } | undefined
}

/** The part of OpenTelemetry's `Context` that starting a span needs. */
export interface OtelContext {
  getValue(key: symbol): unknown
  setValue(key: symbol, value: unknown): OtelContext
  deleteValue(key: symbol): OtelContext
}

interface SpanWithContext {
  spanContext?(): SpanContextLike
}

/** `@opentelemetry/api` looks the active span up under this key. */
const SPAN_KEY = Symbol.for("OpenTelemetry Context Key SPAN")
const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/

let spans: WeakMap<Request, SpanWithContext> | null = null
let enabled: WeakSet<Request> | null = null
let disabled: WeakSet<Request> | null = null

export function rememberSpan(req: Request, span: SpanWithContext): void {
  if (spans === null) spans = new WeakMap()
  spans.set(req, span)
}

export function enablePropagation(req: Request): void {
  if (enabled === null) enabled = new WeakSet()
  enabled.add(req)
  disabled?.delete(req)
}

export function disablePropagation(req: Request): void {
  if (disabled === null) disabled = new WeakSet()
  disabled.add(req)
  enabled?.delete(req)
}

/** Reads `traceparent`. Returns null when it's missing or malformed, as the spec asks. */
export function parseTraceparent(header: string | null): SpanContextLike | null {
  const m = header === null ? null : TRACEPARENT.exec(header.trim())
  if (m === null) return null
  const [, version, traceId, spanId, flags, extra] = m
  if (version === "ff" || (version === "00" && extra !== undefined)) return null
  if (/^0+$/.test(traceId!) || /^0+$/.test(spanId!)) return null
  return { traceId: traceId!, spanId: spanId!, traceFlags: Number.parseInt(flags!, 16) & 1 }
}

/** Parent context for the request's span, or undefined when the caller sent none. */
export function remoteContext(req: Request): OtelContext | undefined {
  const remote = parseTraceparent(req.headers.get("traceparent"))
  if (remote === null) return undefined
  const traceState = parseTracestate(req.headers.get("tracestate"))
  const spanContext = { ...remote, isRemote: true, ...(traceState && { traceState }) }
  return context(
    new Map([[SPAN_KEY, { spanContext: () => spanContext, isRecording: () => false }]]),
  )
}

export interface TraceHeadersOptions {
  /**
   * Forward inbound `traceparent` / `tracestate` headers when no active tracer span exists
   * and `otel({ acceptTraceparent: true })` did not run. Default: `false`.
   */
  readonly trustIncoming?: boolean
}

/**
 * Headers that let a service you call join this trace:
 *
 *   fetch(url, { headers: traceHeaders(c) })
 *
 * Empty when there is no trace. When no tracer span is active, inbound `traceparent` /
 * `tracestate` headers are only forwarded if `otel({ acceptTraceparent: true })` ran on
 * the request or `{ trustIncoming: true }` is explicitly passed. Send them only to
 * services you trust with your trace IDs.
 */
export function traceHeaders(
  c: { readonly req: Request },
  opts: TraceHeadersOptions = {},
): Record<string, string> {
  const root = originalRequest(c.req)
  const same = root === c.req
  const own = (spans?.get(c.req) ?? (same ? undefined : spans?.get(root)))?.spanContext?.()
  const trustInbound =
    !disabled?.has(c.req) &&
    (same || !disabled?.has(root)) &&
    (enabled?.has(c.req) === true ||
      (!same && enabled?.has(root) === true) ||
      opts.trustIncoming === true)
  const span = own ?? (trustInbound ? parseTraceparent(c.req.headers.get("traceparent")) : null)
  if (span === null) return {}
  const flags = (span.traceFlags & 0xff).toString(16).padStart(2, "0")
  const state = own
    ? own.traceState?.serialize()
    : parseTracestate(c.req.headers.get("tracestate"))?.serialize()
  return {
    traceparent: `00-${span.traceId}-${span.spanId}-${flags}`,
    ...(state && { tracestate: state }),
  }
}

function context(values: ReadonlyMap<symbol, unknown>): OtelContext {
  return {
    getValue: (key) => values.get(key),
    setValue: (key, value) => context(new Map(values).set(key, value)),
    deleteValue: (key) => context(new Map([...values].filter(([k]) => k !== key))),
  }
}

interface TraceState {
  get(key: string): string | undefined
  set(key: string, value: string): TraceState
  unset(key: string): TraceState
  serialize(): string
}

function parseTracestate(header: string | null): TraceState | null {
  if (!header || header.length > 512 || /[\r\n]/.test(header)) return null
  const entries = header.split(",").flatMap((part): [string, string][] => {
    const eq = part.indexOf("=")
    if (eq <= 0) return []
    const key = part.slice(0, eq).trim()
    const val = part.slice(eq + 1).trim()
    return key.length > 0 && val.length > 0 ? [[key, val]] : []
  })
  return entries.length > 0 && entries.length <= 32 ? traceState(entries) : null
}

function traceState(entries: readonly [string, string][]): TraceState {
  const without = (key: string) => entries.filter(([k]) => k !== key)
  return {
    get: (key) => entries.find(([k]) => k === key)?.[1],
    // The spec puts the most recently changed entry first.
    set: (key, value) => traceState([[key, value], ...without(key)]),
    unset: (key) => traceState(without(key)),
    serialize: () => entries.map(([k, v]) => `${k}=${v}`).join(","),
  }
}
