/**
 * @hyper/evlog — native evlog wide-event observability for Hyper.
 *
 * One line wires `evlog.config.ts` (or inline options) into a Hyper app:
 *
 *   import { hyper } from "@hyper/core"
 *   import { evlog } from "@hyper/evlog"
 *   import config from "./evlog.config"
 *
 *   export default hyper()
 *     .use(evlog(config))
 *     .get("/orders/:id", ({ params, ctx }) => {
 *       ctx.log.set({ order: { id: params.id } })
 *       return { id: params.id }
 *     })
 *
 * Features:
 * - Typed `ctx.log` (`ForkableLogger`) with zero `declare module` or generic boilerplate.
 * - `useLogger()` and `getLogger()` backed by `AsyncLocalStorage` across handlers, services,
 *   middleware, and `log.fork()` background tasks.
 * - Accepts `defineEvlog()` configs directly (no manual `initLogger` / `toLoggerConfig` /
 *   `toMiddlewareOptions` split) or inline options.
 * - Safe by default: PII/secret redaction enabled and `app.env.secrets` auto-redacted;
 *   incoming `X-Request-Id` sanitized before use.
 * - Seamless `EvlogError` & `HyperError` interoperability (`why`, `fix`, `code`, `status`,
 *   RFC 9457 `formatError`, with `EvlogError.internal` kept strictly in server logs).
 * - Deferred wide-event emission for SSE, NDJSON, and Vercel AI SDK streaming responses.
 * - Graceful shutdown drain flushing via Hyper's `dispose()` lifecycle.
 * - Full `app.fetch()`, `Bun.serve({ routes })`, `app.invoke()`, and static route parity.
 */

import {
  type AppContext,
  HYPER_PLUGIN_EXTEND,
  type Hyper,
  type HyperContextExtension,
  HyperError,
  type HyperPlugin,
  type Route,
  type RouteMap,
  errorWireStatus,
  generateRequestId,
  setRequestId,
} from "@hyper/core"
import {
  type AuditableLogger,
  type DrainContext,
  type EnrichContext,
  type EvlogConfig,
  EvlogError,
  type ForkableLogger,
  type RedactConfig,
  type TailSamplingContext,
  type WideEvent,
} from "evlog"
import {
  type BaseEvlogOptions,
  type FrameworkRequestHandle,
  extractErrorStatus,
  flushPendingDrains,
  shouldDeferEmitForResponse,
} from "evlog/toolkit"
import { evlogErrorToHyperError } from "./errors.ts"
import { buildEffectiveMiddlewareOptions } from "./redact.ts"
import { REQUEST_ID_HEADER, getIntegration, getLogger, useLogger } from "./storage.ts"
import { bindStreamToLoggerStorage } from "./stream.ts"

export type {
  AuditableLogger,
  DrainContext,
  EnrichContext,
  EvlogConfig,
  ForkableLogger,
  RedactConfig,
  TailSamplingContext,
  WideEvent,
}

export { getLogger, useLogger }

/**
 * Options accepted by `evlog()` and `evlogPlugin()`.
 *
 * Accepts either a full `EvlogConfig` produced by `defineEvlog()` in
 * `evlog.config.ts` or inline middleware/logger options, plus Hyper-specific
 * controls.
 */
export interface EvlogHyperOptions extends EvlogConfig {
  /**
   * Record the matched Hyper route pattern (e.g. `"/orders/:id"`) as `route`
   * on the wide event alongside the concrete `path` (`"/orders/42"`).
   * Default: `true`.
   */
  readonly includeRoutePattern?: boolean
  /**
   * Convert thrown `EvlogError` instances (from `evlog`'s `createError()`) into
   * `HyperError` wire responses so their `status`, `code`, `message`, `why`,
   * `fix`, `link`, and `data` reach clients and `formatError` (RFC 9457),
   * while keeping `EvlogError.internal` strictly inside server logs.
   * Non-`EvlogError` errors remain masked as `500 Internal Server Error`.
   * Default: `true`.
   */
  readonly bridgeEvlogErrors?: boolean
  /**
   * Emit wide events for unmatched requests (`404`, `405`, `preRoute`
   * short-circuits, method-override rejections). Respects `include`/`exclude`.
   * Default: `true`.
   */
  readonly logUnmatched?: boolean
  /**
   * Honor a sanitized incoming `X-Request-Id` header (printable ASCII without
   * quotes, whitespace, or control chars, <= 128 chars). Invalid or missing
   * values fall back to `ctx.requestId` or a fresh UUIDv7.
   * Default: `true`.
   */
  readonly honorRequestId?: boolean
  /**
   * Echo the resolved request ID on the response `X-Request-Id` header when not
   * already present. Default: `false`.
   */
  readonly setRequestIdHeader?: boolean
  /**
   * Deadline in milliseconds for `flushPendingDrains()` during `app.dispose()`
   * / graceful shutdown. Default: `5000`.
   */
  readonly flushTimeoutMs?: number
}

/** Builder extension returned by `evlog()` that adds typed `ctx.log` to `Hyper`. */
export interface EvlogExtension extends HyperContextExtension<{ readonly log: ForkableLogger }> {}

interface RequestState {
  readonly handle: FrameworkRequestHandle
  finished: boolean
  deferred: boolean
  originalError?: unknown
}

/**
 * Low-level `HyperPlugin` factory for `app({ plugins: [evlogPlugin(config)] })`.
 *
 * Prefer `hyper().use(evlog(config))` when using the `Hyper` chain API so
 * `ctx.log` is automatically typed on every route handler.
 */
const EVLOG_BUILD_STATE = Symbol("hyper.evlog.buildState")

interface EvlogBuildState {
  middlewareOptions: BaseEvlogOptions | null
}

export function evlogPlugin(options: EvlogHyperOptions = {}): HyperPlugin {
  const includeRoutePattern = options.includeRoutePattern ?? true
  const bridgeEvlogErrors = options.bridgeEvlogErrors ?? true
  const logUnmatched = options.logUnmatched ?? true
  const honorRequestId = options.honorRequestId ?? true
  const setRequestIdHeader = options.setRequestIdHeader ?? false
  const flushTimeoutMs = options.flushTimeoutMs ?? 5_000

  const fallbackState: EvlogBuildState = { middlewareOptions: null }
  const pendingStates: EvlogBuildState[] = []

  const ctxState = new WeakMap<object, RequestState>()
  const handledReqs = new WeakSet<Request>()
  const reqIds = new WeakMap<Request, string>()

  const getMiddlewareOptions = (ctx: AppContext | undefined): BaseEvlogOptions => {
    const state =
      ctx !== undefined
        ? ((ctx as Record<PropertyKey, unknown>)[EVLOG_BUILD_STATE] as EvlogBuildState | undefined)
        : undefined
    const target = state ?? fallbackState
    return (target.middlewareOptions ??= buildEffectiveMiddlewareOptions(options, []))
  }

  const startForRequest = (
    req: Request,
    ctx: AppContext | undefined,
    route: Route | undefined,
  ): RequestState => {
    const handle = getIntegration().start({ req, ctx, honorRequestId }, getMiddlewareOptions(ctx))
    const requestId = handle.middlewareOptions.requestId ?? generateRequestId()

    if (ctx !== undefined) {
      // Excluded / disabled routes skip `attachLogger`, so bind the returned
      // filtered/no-op logger explicitly so `ctx.log` and `ctx.log.audit()` stay valid.
      if (handle.skipped) {
        ;(ctx as unknown as { log: ForkableLogger }).log = handle.logger as ForkableLogger
      }
      setRequestId(ctx, requestId)
    }

    if (!handle.skipped && includeRoutePattern && route !== undefined) {
      handle.logger.set({ route: route.path })
    }

    handledReqs.add(req)
    reqIds.set(req, requestId)

    const state: RequestState = {
      handle,
      finished: false,
      deferred: false,
    }
    if (ctx !== undefined) {
      ctxState.set(ctx, state)
    }
    return state
  }

  return {
    name: "@hyper/evlog",
    reportsErrors: true,

    context() {
      const state: EvlogBuildState = { middlewareOptions: null }
      pendingStates.push(state)
      return { [EVLOG_BUILD_STATE]: state }
    },

    build(app) {
      const state = pendingStates.shift() ?? fallbackState
      const secrets = app.config.plugins?.flatMap((p) => p.envConfig?.secrets ?? []) ?? []
      state.middlewareOptions = buildEffectiveMiddlewareOptions(options, secrets)
    },

    transformRoute(route) {
      const { staticResponse, ...rest } = route
      const origHandler =
        route.kind === "static" && staticResponse !== undefined
          ? () => staticResponse.clone()
          : route.handler

      return {
        ...rest,
        kind: "fn",
        handler: async (ictx) => {
          const state = ctxState.get(ictx.ctx)
          if (!state) {
            return origHandler(ictx)
          }
          state.originalError = undefined
          try {
            const out = await state.handle.runWith(() => origHandler(ictx))
            if (
              out instanceof Response &&
              !state.finished &&
              !state.handle.skipped &&
              shouldDeferEmitForResponse(out)
            ) {
              state.deferred = true
              state.finished = true
              const scoped = bindStreamToLoggerStorage(out, state.handle.logger)
              return await state.handle.finishResponse(scoped, { status: scoped.status })
            }
            return out
          } catch (err) {
            if (bridgeEvlogErrors) {
              const evlogErr = EvlogError.isEvlogError(err)
                ? err
                : err instanceof HyperError &&
                    err.status === 500 &&
                    err.code === "internal_error" &&
                    EvlogError.isEvlogError(err.cause)
                  ? err.cause
                  : null
              if (evlogErr !== null) {
                state.originalError = evlogErr
                throw evlogErrorToHyperError(evlogErr)
              }
            }
            throw err
          }
        },
      }
    },

    request: {
      before({ req, ctx, route }) {
        startForRequest(req, ctx, route)
      },

      async after({ ctx, res }) {
        const state = ctxState.get(ctx)
        if (!state || state.finished || state.deferred || state.handle.skipped) return
        state.finished = true
        await state.handle.finish({ status: res.status })
      },

      async onError({ req, ctx, error, route }) {
        const state = ctxState.get(ctx) ?? startForRequest(req, ctx, route)
        if (state.finished || state.handle.skipped) return
        state.finished = true

        const loggedError = state.originalError ?? error
        const wireStatus = errorWireStatus(error)
        if (extractErrorStatus(loggedError) !== wireStatus) {
          state.handle.logger.error(
            loggedError instanceof Error ? loggedError : new Error(String(loggedError)),
          )
          await state.handle.finish({ status: wireStatus })
          return
        }

        await state.handle.finish({ error: loggedError })
      },

      async onResponse({ req, res }) {
        if (logUnmatched && !handledReqs.has(req)) {
          const state = startForRequest(req, undefined, undefined)
          if (!state.handle.skipped) {
            state.finished = true
            await state.handle.finish({ status: res.status })
          }
        }
        if (setRequestIdHeader && !res.headers.has(REQUEST_ID_HEADER)) {
          const id = reqIds.get(req)
          if (id !== undefined) {
            try {
              res.headers.set(REQUEST_ID_HEADER, id)
            } catch {
              // Response.redirect() / proxied fetch() responses can carry immutable Headers.
            }
          }
        }
      },
    },

    async dispose() {
      await flushPendingDrains(flushTimeoutMs)
    },
  }
}

/**
 * Wire [evlog](https://www.evlog.dev) wide-event observability into a Hyper app
 * and add typed `ctx.log` (`ForkableLogger`) to every route handler.
 *
 * Pass your `evlog.config.ts` directly, pass inline options, or call `evlog()`
 * with no arguments if `initLogger()` was already called.
 *
 * @example
 * ```ts
 * import { hyper } from "@hyper/core"
 * import { evlog } from "@hyper/evlog"
 * import config from "./evlog.config"
 *
 * export default hyper()
 *   .use(evlog(config))
 *   .get("/orders/:id", ({ params, ctx }) => {
 *     ctx.log.set({ order: { id: params.id } })
 *     return { id: params.id }
 *   })
 * ```
 */
export function evlog(options: EvlogHyperOptions = {}): EvlogExtension {
  const apply = <C extends AppContext, R extends RouteMap = {}, P extends string = string>(
    app: Hyper<C, R, P>,
  ): Hyper<C & { readonly log: ForkableLogger }, R, P> => {
    app.plugin(evlogPlugin(options))
    return app as unknown as Hyper<C & { readonly log: ForkableLogger }, R, P>
  }
  return Object.assign(apply, { [HYPER_PLUGIN_EXTEND]: true as const })
}
