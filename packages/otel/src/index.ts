/**
 * @hyper/otel — OpenTelemetry-flavored request spans + SLO histograms.
 *
 * The full OTLP exporter is wired via the user's `@opentelemetry/sdk-node`
 * setup (we reuse the global provider). This middleware just emits spans
 * when an `otel.Tracer` is provided, and always pushes duration samples
 * into our built-in SLO recorder.
 */

import { type HandlerReturn, type Middleware, isThenable, tagMiddleware } from "@hyper/core"
import {
  type OtelContext,
  type SpanContextLike,
  disablePropagation,
  enablePropagation,
  rememberSpan,
  remoteContext,
} from "./propagation.ts"
import { SloRecorder } from "./slo.ts"

export { traceHeaders } from "./propagation.ts"
export type { OtelContext, SpanContextLike, TraceHeadersOptions } from "./propagation.ts"
export { SloRecorder } from "./slo.ts"
export type { SloTarget } from "./slo.ts"

export interface OtelConfig {
  readonly tracer?: TracerLike
  readonly recorder?: SloRecorder
  /**
   * Continue the caller's trace when the request has a `traceparent` header.
   * Default: `false` (safe for public APIs, where untrusted clients could pick
   * trace IDs, suppress tracing with `-00`, or force 100% sampling with `-01`).
   * Set `true` only behind a trusted internal gateway or service mesh.
   */
  readonly acceptTraceparent?: boolean
}

/** `SpanKind.SERVER` in `@opentelemetry/api`. */
const SPAN_KIND_SERVER = 1

interface SpanLike {
  setAttribute(key: string, value: unknown): void
  setStatus(status: { code: number; message?: string }): void
  end(): void
  recordException?(e: unknown): void
  spanContext?(): SpanContextLike
}

interface TracerLike {
  startSpan(
    name: string,
    options?: { kind?: number; attributes?: Record<string, unknown> },
    context?: OtelContext,
  ): SpanLike
}

export function otel(config: OtelConfig = {}): Middleware {
  const recorder = config.recorder ?? new SloRecorder()
  const tracer = config.tracer
  const acceptTraceparent = config.acceptTraceparent ?? false

  const mw: Middleware = ({ req, path, next }) => {
    if (acceptTraceparent) enablePropagation(req)
    else disablePropagation(req)
    const span =
      tracer !== undefined
        ? tracer.startSpan(
            `${req.method} ${path}`,
            {
              kind: SPAN_KIND_SERVER,
              attributes: {
                "http.request.method": req.method,
                "http.route": path,
                // Query strings can carry tokens.
                "url.full": req.url.split("?", 1)[0]!,
              },
            },
            acceptTraceparent ? remoteContext(req) : undefined,
          )
        : undefined
    if (span !== undefined) rememberSpan(req, span)
    const t0 = performance.now()
    const finishOk = (out: HandlerReturn): HandlerReturn => {
      const dt = performance.now() - t0
      recorder.record(path, dt)
      if (span !== undefined) {
        const status = out instanceof Response ? out.status : 200
        span.setAttribute("http.response.status_code", status)
        span.setAttribute("http.duration_ms", dt)
        span.setStatus(status >= 500 ? { code: 2, message: `HTTP ${status}` } : { code: 1 })
        span.end()
      }
      return out
    }
    const finishErr = (error: unknown): never => {
      const dt = performance.now() - t0
      recorder.record(path, dt)
      if (span !== undefined) {
        span.setAttribute("http.duration_ms", dt)
        span.setStatus({ code: 2, message: String(error) })
        span.recordException?.(error)
        span.end()
      }
      throw error
    }
    try {
      const out = next()
      if (isThenable<HandlerReturn>(out)) {
        return out.then(finishOk, finishErr)
      }
      return finishOk(out)
    } catch (error) {
      return finishErr(error)
    }
  }

  return tagMiddleware(mw, "@hyper/otel")
}
