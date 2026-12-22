/**
 * log({ ... }) — the reference plugin.
 *
 * Wires a per-request LogBuilder into `ctx.log` via the plugin protocol:
 *
 *   - `context()` — nothing (we want per-request state, not a singleton)
 *   - `request.before` — constructs a LogBuilder and attaches it to ctx.log
 *   - `request.after` — finishes the event with status/duration/route
 *   - `request.onError` — finishes the event at `error` level with why/fix
 *
 * Request correlation: we hook `ctx.log` directly on the AppContext object.
 * Because plugins run against the same `ctx` for before/after/onError, this
 * is safe without AsyncLocalStorage (which is reserved for useEnv()).
 */

import { HyperError, type HyperPlugin, requestPathname } from "@hyper/core"
import { createLogBuilder } from "./builder.ts"
import { stdoutDrain } from "./drains.ts"
import { compileRedactSet, DEFAULT_REDACT, redactWithSet } from "./redact.ts"
import type { LogBuilder, LogConfig, LogEvent } from "./types.ts"

const REQUEST_ID_HEADER = "x-request-id"

function makeId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID()
  return `r_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
}

export interface HyperLogPluginConfig extends LogConfig {
  /** Tag every event with this service name. */
  service?: string
  /** If true, include `req.headers` (with redaction). Default: false. */
  includeHeaders?: boolean
}

export function log(config: HyperLogPluginConfig = {}): HyperPlugin {
  const drains = config.drains ?? [stdoutDrain()]
  const minLevel = config.level ?? "info"
  const clock = config.clock ?? Date.now
  const baseRedact = config.redact ?? DEFAULT_REDACT
  const baseRedactSet = compileRedactSet(baseRedact)
  let redactSet = baseRedactSet
  const sampleRate = config.sampleRate ?? 1
  const keep = config.keep
  const service = config.service
  const includeHeaders = config.includeHeaders === true

  const render = (event: LogEvent): LogEvent => {
    const masked = redactWithSet(event, redactSet) as LogEvent
    if (service !== undefined && masked.service === undefined) {
      ;(masked as Record<string, unknown>).service = service
    }
    return masked
  }
  const sample = (event: LogEvent): boolean => {
    if (sampleRate >= 1) return true
    if (keep?.(event)) return true
    return Math.random() < sampleRate
  }

  return {
    name: "@hyper/log",
    reportsErrors: true,
    build(app) {
      const secrets = app.__config.env?.secrets
      redactSet =
        secrets && secrets.length > 0
          ? compileRedactSet([...baseRedact, ...secrets])
          : baseRedactSet
    },
    async dispose() {
      // Batching drains still hold the last events.
      await Promise.all(
        drains.map(async (drain) => {
          try {
            await (drain.close ?? drain.flush)?.call(drain)
          } catch (e) {
            console.error(`@hyper/log: closing drain "${drain.name}" failed:`, e)
          }
        }),
      )
    },
    request: {
      before({ req, ctx }) {
        const startedAt = clock()
        const requestId = req.headers.get(REQUEST_ID_HEADER) ?? makeId()
        const parentFields: Record<string, unknown> = {
          request_id: requestId,
          method: req.method,
          path: requestPathname(req),
        }
        if (includeHeaders) {
          parentFields.headers = Object.fromEntries(req.headers.entries())
        }
        const log = createLogBuilder({
          drains,
          minLevel,
          clock,
          render,
          sample,
          parentFields,
        })
        const ctxMut = ctx as unknown as {
          log: LogBuilder
          _logStartedAt: number
          _logRequestId: string
        }
        ctxMut.log = log
        ctxMut._logStartedAt = startedAt
        ctxMut._logRequestId = requestId
      },
      after({ ctx, res, route }) {
        const ctxAny = ctx as unknown as {
          log?: LogBuilder
          _logStartedAt?: number
        }
        const log = ctxAny.log
        if (!log) return
        const fields: Record<string, unknown> = { status: res.status }
        if (ctxAny._logStartedAt) {
          fields.duration_ms = clock() - ctxAny._logStartedAt
        }
        if (route) {
          fields.route = route.path
          fields.method = route.method
        }
        log.set(fields)
        const level = res.status >= 500 ? "error" : res.status >= 400 ? "warn" : "info"
        log.level(level).finish("request")
      },
      onError({ ctx, error, route }) {
        const ctxAny = ctx as unknown as {
          log?: LogBuilder
          _logStartedAt?: number
        }
        const log = ctxAny.log
        if (!log) return
        const durMs = ctxAny._logStartedAt ? clock() - ctxAny._logStartedAt : undefined
        const err = error as Partial<Error> & { code?: string; why?: string; fix?: string }
        const status = error instanceof HyperError ? error.status : 500
        log.set({
          status,
          ...(durMs !== undefined ? { duration_ms: durMs } : {}),
          ...(route ? { route: route.path, method: route.method } : {}),
          err: {
            name: err?.name,
            message: err?.message ?? String(error),
            code: err?.code,
            why: err?.why,
            fix: err?.fix,
            // Declared errors are expected; for the rest, the client only sees a generic 500.
            ...(!(error instanceof HyperError) && { stack: err?.stack }),
          },
        })
        log.level(status >= 500 ? "error" : "warn").finish("request_error")
      },
    },
  }
}
