/**
 * log({ ... }) — the reference plugin.
 *
 * Wires a per-request LogBuilder into `ctx.log` via the plugin protocol:
 *
 *   - `context()` — binds an isolated per-build redaction slot via a private symbol
 *   - `build(app)` — populates that build's redaction set with all `envConfig.secrets`
 *   - `request.before` — constructs a LogBuilder and attaches it to ctx.log
 *   - `request.after` — finishes the event with status/duration/route
 *   - `request.onError` — finishes the event at `error` / `warn` level with why/fix
 *
 * Request metadata (`startedAt`, `log`) is stored in a plugin-local WeakMap and
 * request IDs use `@hyper/core`'s `setRequestId()` so no underscore properties
 * ever leak onto `ctx`.
 */

import {
  HyperError,
  type HyperPlugin,
  errorWireStatus,
  requestPathname,
  resolveRequestId,
  setRequestId,
} from "@hyper/core"
import { createLogBuilder } from "./builder.ts"
import { stdoutDrain } from "./drains.ts"
import { DEFAULT_REDACT, compileRedactSet, getDefaultRedactSet, redactWithSet } from "./redact.ts"
import type { LogBuilder, LogConfig, LogEvent } from "./types.ts"

const LOG_BUILD_STATE = Symbol("hyper.log.buildState")

interface BuildState {
  redactSet: ReadonlySet<string>
}

interface RequestLogState {
  readonly log: LogBuilder
  readonly startedAt: number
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
  const baseRedact =
    config.redact === undefined ? DEFAULT_REDACT : [...DEFAULT_REDACT, ...config.redact]
  const baseRedactSet =
    config.redact === undefined ? getDefaultRedactSet() : compileRedactSet(baseRedact)
  const sampleRate = config.sampleRate ?? 1
  const keep = config.keep
  const service = config.service
  const includeHeaders = config.includeHeaders === true

  const fallbackState: BuildState = { redactSet: baseRedactSet }
  const pendingStates: BuildState[] = []
  const requestStates = new WeakMap<object, RequestLogState>()

  const getRedactSet = (ctx: object): ReadonlySet<string> => {
    const state = (ctx as Record<PropertyKey, unknown>)[LOG_BUILD_STATE] as BuildState | undefined
    return state?.redactSet ?? fallbackState.redactSet
  }

  const makeRender =
    (redactSet: ReadonlySet<string>) =>
    (event: LogEvent): LogEvent => {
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

  const createRequestBuilder = (req: Request, ctx: object): LogBuilder => {
    const requestId = resolveRequestId(req)
    setRequestId(ctx, requestId)
    const parentFields: Record<string, unknown> = {
      request_id: requestId,
      method: req.method,
      path: requestPathname(req),
    }
    if (includeHeaders) {
      parentFields.headers = Object.fromEntries(req.headers.entries())
    }
    const builder = createLogBuilder({
      drains,
      minLevel,
      clock,
      render: makeRender(getRedactSet(ctx)),
      sample,
      parentFields,
    })
    ;(ctx as { log?: LogBuilder }).log = builder
    return builder
  }

  return {
    name: "@hyper/log",
    reportsErrors: true,
    context() {
      const state: BuildState = { redactSet: baseRedactSet }
      pendingStates.push(state)
      return { [LOG_BUILD_STATE]: state }
    },
    build(app) {
      const state = pendingStates.shift() ?? fallbackState
      const secrets = app.config.plugins?.flatMap((p) => p.envConfig?.secrets ?? []) ?? []
      state.redactSet =
        secrets.length > 0 ? compileRedactSet([...baseRedact, ...secrets]) : baseRedactSet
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
        const builder = createRequestBuilder(req, ctx)
        requestStates.set(ctx, { log: builder, startedAt })
      },
      after({ ctx, res, route }) {
        const state = requestStates.get(ctx)
        if (!state) return
        const fields: Record<string, unknown> = { status: res.status }
        if (state.startedAt !== undefined) {
          fields.duration_ms = clock() - state.startedAt
        }
        if (route) {
          fields.route = route.path
          fields.method = route.method
        }
        state.log.set(fields)
        const level = res.status >= 500 ? "error" : res.status >= 400 ? "warn" : "info"
        state.log.level(level).finish("request")
      },
      onError({ req, ctx, error, route }) {
        const state = requestStates.get(ctx)
        const builder = state?.log ?? createRequestBuilder(req, ctx)
        const durMs =
          state !== undefined && state.startedAt !== undefined
            ? clock() - state.startedAt
            : undefined
        const err = error as Partial<Error> & { code?: string; why?: string; fix?: string }
        const status = errorWireStatus(error)
        builder.set({
          status,
          ...(durMs !== undefined ? { duration_ms: durMs } : {}),
          ...(route ? { route: route.path, method: route.method } : {}),
          err: {
            name: err?.name,
            message: err?.message ?? String(error),
            code: err?.code,
            why: err?.why,
            fix: err?.fix,
            // Declared errors and 4xx client rejections are expected; include stack for unexpected 5xx.
            ...(status >= 500 && !(error instanceof HyperError) && { stack: err?.stack }),
          },
        })
        builder.level(status >= 500 ? "error" : "warn").finish("request_error")
      },
    },
  }
}
