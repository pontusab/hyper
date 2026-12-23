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
  HyperError,
  type HyperPlugin,
  PrototypePollutionError,
  type Route,
  SchemaValidationError,
  requestPathname,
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
  initLogger,
  toLoggerConfig,
  toMiddlewareOptions,
} from "evlog"
import {
  type BaseEvlogOptions,
  type FrameworkRequestHandle,
  defineFrameworkIntegration,
  extractErrorStatus,
  flushPendingDrains,
  redactEvent,
  resolveRedactConfig,
  shouldDeferEmitForResponse,
} from "evlog/toolkit"
import { createLoggerStorage } from "evlog/toolkit/storage"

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

const BUN_BODY_LIMIT = "Request body exceeded maxRequestBodySize"
const REQUEST_ID_HEADER = "x-request-id"
const MAX_REQUEST_ID_LENGTH = 128

const loggerStorage = createLoggerStorage(
  "plugin context. Make sure .use(evlog()) is registered on your Hyper app.",
  "evlog:hyper",
)
const storage = loggerStorage.storage

/**
 * Get the active request-scoped evlog logger from anywhere in the call stack
 * (services, repositories, middleware) without threading `ctx` through every
 * function. Throws when called outside an active `@hyper/evlog` request.
 *
 * Inside route handlers, `ctx.log` returns the same `ForkableLogger`.
 */
export function useLogger<T extends object = Record<string, unknown>>(): AuditableLogger<T> {
  return loggerStorage.useLogger<T>()
}

/**
 * Non-throwing twin of {@link useLogger}. Returns the active request logger
 * or `undefined` when called outside an active `@hyper/evlog` request.
 */
export function getLogger<T extends object = Record<string, unknown>>():
  AuditableLogger<T> | undefined {
  return loggerStorage.getLogger<T>()
}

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
export interface EvlogExtension {
  <C extends AppContext>(app: Hyper<C>): Hyper<C & { readonly log: ForkableLogger }>
  readonly [HYPER_PLUGIN_EXTEND]: true
}

interface ExtractCtx {
  readonly req: Request
  readonly ctx: AppContext | undefined
  readonly honorRequestId: boolean
}

interface RequestState {
  readonly handle: FrameworkRequestHandle
  readonly requestId: string
  finished: boolean
  deferred: boolean
  originalError?: unknown
}

function isSafeRequestId(value: string): boolean {
  if (value.length === 0 || value.length > MAX_REQUEST_ID_LENGTH) return false
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    // Printable ASCII excluding whitespace, quotes, and control chars.
    if (c < 33 || c > 126 || c === 34 || c === 39) return false
  }
  return true
}

function generateRequestId(): string {
  if (typeof Bun !== "undefined" && typeof Bun.randomUUIDv7 === "function") {
    return Bun.randomUUIDv7()
  }
  return crypto.randomUUID()
}

function resolveRequestId(
  req: Request,
  ctx: AppContext | undefined,
  honorIncoming: boolean,
): string {
  if (honorIncoming) {
    const incoming = req.headers.get(REQUEST_ID_HEADER)
    if (incoming !== null && isSafeRequestId(incoming)) {
      return incoming
    }
  }
  const fromCtx = (ctx as { readonly requestId?: unknown } | undefined)?.requestId
  if (typeof fromCtx === "string" && isSafeRequestId(fromCtx)) {
    return fromCtx
  }
  return generateRequestId()
}

function hasLoggerConfigFields(options: EvlogHyperOptions): boolean {
  return (
    options.service !== undefined ||
    options.environment !== undefined ||
    options.env !== undefined ||
    options.enabled !== undefined ||
    options.pretty !== undefined ||
    options.dev !== undefined ||
    options.sampling !== undefined ||
    options.silent !== undefined ||
    options.stringify !== undefined ||
    options.minLevel !== undefined
  )
}

function mergeRedactWithSecrets(
  redact: boolean | RedactConfig | undefined,
  secrets: readonly string[],
): boolean | RedactConfig {
  // Explicit opt-out: caller accepted the risk of unredacted logs.
  if (redact === false) return false

  if (secrets.length === 0) {
    return redact === undefined ? true : redact
  }

  if (redact === undefined || redact === true) {
    return { paths: [...secrets] }
  }

  const existing = redact.paths ?? []
  const merged = new Set<string>(existing)
  for (const s of secrets) merged.add(s)
  return { ...redact, paths: [...merged] }
}

function evlogErrorToHyperError(err: EvlogError): HyperError {
  let details: Record<string, unknown> | undefined
  if (err.data !== undefined) {
    // `EvlogError.data` merges `{ code, why, fix, link, ...custom }` — strip
    // fields HyperError already projects at the top level of the error payload.
    for (const [k, v] of Object.entries(err.data)) {
      if (k === "code" || k === "why" || k === "fix" || k === "link") continue
      details ??= {}
      details[k] = v
    }
  }
  return new HyperError({
    status: err.status,
    ...(err.code !== undefined && { code: err.code }),
    message: err.message,
    ...(err.why !== undefined && { why: err.why }),
    ...(err.fix !== undefined && { fix: err.fix }),
    ...(err.link !== undefined && { links: [err.link] }),
    ...(details !== undefined && { details }),
    cause: err,
  })
}

function resolveWireStatus(error: unknown): number {
  if (error instanceof HyperError) return error.status
  if (error instanceof SchemaValidationError) return 400
  if (error instanceof PrototypePollutionError) return 400
  if (error instanceof Error && error.message === BUN_BODY_LIMIT) return 413
  return 500
}

function applyRedactInPlace(event: WideEvent, cfg: RedactConfig): void {
  const masked = redactEvent(event, cfg)
  for (const key of Object.keys(event)) {
    if (!(key in masked)) {
      delete (event as Record<string, unknown>)[key]
    }
  }
  Object.assign(event, masked)
}

function bindStreamToLoggerStorage(response: Response, logger: AuditableLogger): Response {
  const source = response.body
  if (source === null || source.locked) return response

  const reader = source.getReader()
  const wrapped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const result = await storage.run(logger, () => reader.read())
      if (result.done) {
        controller.close()
        return
      }
      controller.enqueue(result.value)
    },
    async cancel(reason) {
      await storage.run(logger, () => reader.cancel(reason))
    },
  })

  const headers = new Headers(response.headers)
  headers.delete("transfer-encoding")
  return new Response(wrapped, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

const integration = defineFrameworkIntegration<ExtractCtx>({
  name: "hyper",
  extractRequest: ({ req, ctx, honorRequestId }) => ({
    method: req.method,
    path: requestPathname(req),
    headers: req.headers,
    requestId: resolveRequestId(req, ctx, honorRequestId),
  }),
  attachLogger: ({ ctx }, logger) => {
    if (ctx !== undefined) {
      ;(ctx as unknown as { log: ForkableLogger }).log = logger
    }
  },
  storage,
})

/**
 * Low-level `HyperPlugin` factory for `app({ plugins: [evlogPlugin(config)] })`.
 *
 * Prefer `hyper().use(evlog(config))` when using the `Hyper` chain API so
 * `ctx.log` is automatically typed on every route handler.
 */
export function evlogPlugin(options: EvlogHyperOptions = {}): HyperPlugin {
  const includeRoutePattern = options.includeRoutePattern ?? true
  const bridgeEvlogErrors = options.bridgeEvlogErrors ?? true
  const logUnmatched = options.logUnmatched ?? true
  const honorRequestId = options.honorRequestId ?? true
  const setRequestIdHeader = options.setRequestIdHeader ?? false
  const flushTimeoutMs = options.flushTimeoutMs ?? 5_000

  const managesGlobalLogger = hasLoggerConfigFields(options)
  let secretOnlyRedact: RedactConfig | undefined

  const buildEffectiveOptions = (secrets: readonly string[]): BaseEvlogOptions => {
    const mergedRedact = mergeRedactWithSecrets(options.redact, secrets)
    const base = toMiddlewareOptions<BaseEvlogOptions>({
      ...options,
      redact: mergedRedact,
    })

    if (managesGlobalLogger) {
      initLogger(
        toLoggerConfig({
          ...options,
          redact: mergedRedact,
        }),
      )
    }

    secretOnlyRedact =
      options.redact !== false && secrets.length > 0
        ? resolveRedactConfig({ builtins: false, paths: [...secrets] })
        : undefined

    // Guarantee `env.secrets` are redacted even when the user initialized
    // evlog globally before `app()` booted (which sets `globallyRedacted`),
    // and ensure `options.redact` still runs on stdout when no drain/enrich
    // is configured (`evlog` skips `runEnrichAndDrain` if both are absent).
    if (secretOnlyRedact) {
      const userEnrich = base.enrich
      const activeSecretRedact = secretOnlyRedact
      return {
        ...base,
        async enrich(enrichCtx) {
          applyRedactInPlace(enrichCtx.event, activeSecretRedact)
          if (userEnrich) {
            await userEnrich(enrichCtx)
            applyRedactInPlace(enrichCtx.event, activeSecretRedact)
          }
        },
      }
    }

    if (!managesGlobalLogger && mergedRedact !== false && !base.enrich && !base.drain) {
      return {
        ...base,
        enrich() {},
      }
    }

    return base
  }

  let middlewareOptions: BaseEvlogOptions = buildEffectiveOptions([])

  const ctxState = new WeakMap<object, RequestState>()
  const handledReqs = new WeakSet<Request>()
  const reqIds = new WeakMap<Request, string>()

  const startForRequest = (
    req: Request,
    ctx: AppContext | undefined,
    route: Route | undefined,
  ): RequestState => {
    const handle = integration.start({ req, ctx, honorRequestId }, middlewareOptions)
    const requestId = handle.middlewareOptions.requestId ?? generateRequestId()

    if (ctx !== undefined) {
      const ctxMut = ctx as unknown as {
        log: ForkableLogger
        _logRequestId: string
      }
      // Excluded / disabled routes skip `attachLogger`, so bind the returned
      // filtered/no-op logger explicitly so `ctx.log` and `ctx.log.audit()` stay valid.
      if (handle.skipped) {
        ctxMut.log = handle.logger as ForkableLogger
      }
      ctxMut._logRequestId = requestId
    }

    if (!handle.skipped && includeRoutePattern && route !== undefined) {
      handle.logger.set({ route: route.path })
    }

    handledReqs.add(req)
    reqIds.set(req, requestId)

    const state: RequestState = {
      handle,
      requestId,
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

    build(app) {
      const secrets = app.__config.env?.secrets
      if (secrets && secrets.length > 0) {
        middlewareOptions = buildEffectiveOptions(secrets)
      }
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
            if (bridgeEvlogErrors && EvlogError.isEvlogError(err)) {
              state.originalError = err
              throw evlogErrorToHyperError(err)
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
        const wireStatus = resolveWireStatus(error)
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
  const apply = <C extends AppContext>(
    app: Hyper<C>,
  ): Hyper<C & { readonly log: ForkableLogger }> => {
    app.plugin(evlogPlugin(options))
    return app as unknown as Hyper<C & { readonly log: ForkableLogger }>
  }
  return Object.assign(apply, { [HYPER_PLUGIN_EXTEND]: true as const })
}
