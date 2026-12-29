/**
 * Request dispatch pipeline, response finalization, and client-safe error mapping
 * shared between `app.ts` and `bun-routes.ts`.
 */

import {
  coerce,
  errorResponse,
  initJson200,
  initSecureJson200,
  initSecureText200,
  initText200,
  isPlainJsonValue,
  jsonInitForStatus,
  prebakedJsonHeaders,
  prebakedSecureJsonHeaders,
  prebakedSecureTextHeaders,
  prebakedTextHeaders,
  secureJsonInitForStatus,
} from "../http/response.ts"
import { parseQueryFromRawUrl, urlHasQueryKey } from "../http/url.ts"
import { makeJsonResponse, makeTextResponse, readEnv } from "@hyper/core/platform"
import { overlayRequestContext } from "./request-extras.ts"
import {
  SchemaValidationError,
  type StandardSchemaV1Props,
  isThenable,
  issuePath,
  parseQuerySync,
  parseStandardSync,
} from "../schema/standard.ts"
import {
  type SecurityDefaults,
  applyDefaultHeadersDirect,
  applyHeaderOverrides,
  findMethodOverrideHeader,
  stripServerHeader,
  withMutableHeaders,
} from "../security/defaults.ts"
import { HyperError, asHyperError } from "../security/error.ts"
import type { ErrorFormatter } from "../security/problem.ts"
import { settle, withTimeout } from "../security/timeout.ts"
import {
  type AppContext,
  type BodyRuntime,
  type HandlerReturn,
  type HttpMethod,
  type Route,
  type RouteHandler,
  type ValidationErrorHandler,
  toAppContext,
} from "../types.ts"
import { RequestContext, getRequestContextOverride, hasContextOverrides } from "./context.ts"
import type { FastFetchFn } from "./fetch-compiler.ts"
import { type BootedState, type CompiledHooks, runHookChain } from "./plugins.ts"

export interface RuntimeConfig {
  readonly useHeaders: boolean
  readonly rejectMethodOverride: boolean
  /** Resolved once per app revision: `headers` on, HSTS env matched, and not opted out. */
  readonly emitHsts: boolean
  readonly rejectProtoKeys: boolean
  readonly maxJsonDepth: number
  readonly checkUrl: boolean
  readonly hooks: CompiledHooks
  readonly formatError: ErrorFormatter | undefined
  readonly validationErrorStatus: number
  readonly onValidationError: ValidationErrorHandler | undefined
  readonly trackDeferred?: (p: Promise<void>) => void
}

function checkValidationStatus(status: number | undefined): number {
  if (status === undefined) return 400
  if (!Number.isInteger(status) || status < 400 || status > 499) {
    throw new RangeError(`hyper: validationErrorStatus must be 400-499, got ${status}`)
  }
  return status
}

export function createRuntimeConfig(
  s: SecurityDefaults,
  hooks: CompiledHooks,
  formatError: ErrorFormatter | undefined,
  nodeEnv: string | undefined = readEnv("NODE_ENV"),
  trackDeferred?: (p: Promise<void>) => void,
  validationErrorStatus?: number,
  onValidationError?: ValidationErrorHandler,
): RuntimeConfig {
  const emitHsts = s.headers && s.hstsEnv !== false && (nodeEnv ?? "development") === s.hstsEnv
  return {
    useHeaders: s.headers,
    rejectMethodOverride: s.rejectMethodOverride,
    emitHsts,
    rejectProtoKeys: s.rejectProtoKeys,
    maxJsonDepth: s.maxJsonDepth,
    checkUrl: s.rejectMethodOverride || emitHsts,
    hooks,
    formatError,
    validationErrorStatus: checkValidationStatus(validationErrorStatus),
    onValidationError,
    ...(trackDeferred !== undefined && { trackDeferred }),
  }
}

export const hasBody = (method: string): boolean =>
  method !== "GET" && method !== "HEAD" && method !== "OPTIONS"

export interface PreparedRoute {
  readonly route: Route
  readonly method: HttpMethod
  readonly path: string
  readonly handler: RouteHandler
  readonly body: BodyRuntime | null
  readonly hasInput: boolean
  readonly timeoutMs: number
  readonly bodyLimitBytes: number
  readonly rawBody: boolean
  readonly validationErrorStatus: number
  readonly headers: Record<string, string> | null
  readonly queryStandard: StandardSchemaV1Props<unknown, unknown> | null
  readonly bodyStandard: StandardSchemaV1Props<unknown, unknown> | null
  /** Lazily pre-compiled monomorphic zero-`RequestContext` dispatcher for `app.fetch()`. */
  fastFetch: FastFetchFn | null | undefined
}

export function prepareRoute(
  route: Route,
  security: SecurityDefaults,
  defaultValidationStatus = 400,
): PreparedRoute {
  const rawBody = route.meta.rawBody === true
  const body = hasBody(route.method) || rawBody ? (route.capabilities?.body ?? null) : null
  if (rawBody && route.body !== undefined) {
    throw new Error(
      `hyper: ${route.method} ${route.path} has both \`rawBody\` and a body schema; remove one.`,
    )
  }
  return {
    route,
    method: route.method,
    path: route.path,
    handler: route.handler,
    body,
    hasInput: !!(route.params || route.query || route.body || route.headers || body),
    timeoutMs:
      typeof route.meta.timeoutMs === "number" ? route.meta.timeoutMs : security.requestTimeoutMs,
    bodyLimitBytes: route.meta.bodyLimitBytes ?? security.bodyLimitBytes,
    rawBody,
    validationErrorStatus: checkValidationStatus(
      route.meta.validationErrorStatus ?? defaultValidationStatus,
    ),
    headers: route.meta.headers ?? null,
    queryStandard: route.query ? route.query["~standard"] : null,
    bodyStandard: route.body ? route.body["~standard"] : null,
    fastFetch: undefined,
  }
}

function tryFastOutput(
  v: HandlerReturn,
  https: boolean,
  rt: RuntimeConfig,
  cr: PreparedRoute,
  ictx: RequestContext | undefined,
): Response | null {
  if (cr.headers !== null) return null
  const emitHsts = https && rt.emitHsts
  const hasSideEffects = ictx !== undefined && ictx.hasResponseSideEffects
  if (typeof v === "string") {
    if (hasSideEffects) {
      const base = rt.useHeaders ? prebakedSecureTextHeaders(emitHsts) : prebakedTextHeaders()
      const headers = ictx.takeHeadersForResponse(base)
      if (headers !== null) return makeTextResponse(v, { headers })
    }
    return rt.useHeaders
      ? makeTextResponse(v, initSecureText200(emitHsts))
      : makeTextResponse(v, initText200(), true)
  }
  if (v !== null && typeof v === "object" && isPlainJsonValue(v)) {
    if (hasSideEffects) {
      const base = rt.useHeaders ? prebakedSecureJsonHeaders(emitHsts) : prebakedJsonHeaders()
      const headers = ictx.takeHeadersForResponse(base)
      if (headers !== null) return makeJsonResponse(v, { headers })
    }
    return rt.useHeaders
      ? makeJsonResponse(v, initSecureJson200(emitHsts))
      : makeJsonResponse(v, initJson200(), true)
  }
  return null
}

function applyAndFinalize(
  res: Response,
  https: boolean,
  rt: RuntimeConfig,
  cr: PreparedRoute,
  ictx: RequestContext | undefined,
): Response {
  const staged =
    ictx !== undefined && ictx.hasResponseSideEffects ? ictx.applyResponseSideEffects(res) : res
  const out = finalize(staged, https, rt, cr.headers)
  ictx?.flushDeferred(rt.trackDeferred)
  return out
}

function finalizeOutput(
  v: HandlerReturn,
  https: boolean,
  rt: RuntimeConfig,
  cr: PreparedRoute,
  ictx: RequestContext | undefined,
): Response {
  const fast = tryFastOutput(v, https, rt, cr, ictx)
  if (fast !== null) {
    ictx?.flushDeferred(rt.trackDeferred)
    return fast
  }
  return applyAndFinalize(coerce(v), https, rt, cr, ictx)
}

/** Finalize sync or async handler output on the zero-overhead fast path. */
export function finishOutput(
  out: HandlerReturn | Promise<HandlerReturn>,
  https: boolean,
  rt: RuntimeConfig,
  cr: PreparedRoute,
  req?: Request,
  ictx?: RequestContext,
  applyTimeout = true,
): Response | Promise<Response> {
  if (out instanceof Response) return applyAndFinalize(out, https, rt, cr, ictx)
  if (!isThenable<HandlerReturn>(out)) return finalizeOutput(out, https, rt, cr, ictx)
  return settle(
    out,
    applyTimeout ? cr.timeoutMs : 0,
    (v) => finalizeOutput(v, https, rt, cr, ictx),
    (e) => handleErrorSync(e, https, rt, false, req, ictx, cr.headers),
  )
}

function applyCtxOverride(rec: Record<string, unknown>, req: Request): AppContext {
  const override = getRequestContextOverride(req)
  if (override !== undefined) Object.assign(rec, override)
  return overlayRequestContext(toAppContext(rec), req)
}

function readHeadersMap(req: Request): Record<string, string> {
  const h: Record<string, string> = {}
  req.headers.forEach((v, k) => {
    h[k] = v
  })
  return h
}

const INPUT_UNSET: unknown = {}

const INPUT_ERROR_CODES =
  "|invalid_json|invalid_form_data|prototype_pollution_rejected|json_too_deep|too_many_form_fields|"

function finishError(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  req: Request,
  https: boolean,
  booted: BootedState,
  ctx: AppContext | undefined,
  err: unknown,
  ictx: RequestContext | undefined,
  customRes?: Response,
): Response | Promise<Response> {
  const { hooks } = rt
  const emit = (): Response => {
    if (customRes !== undefined) {
      ictx?.flushDeferred(rt.trackDeferred)
      return finalize(customRes, https, rt, cr.headers)
    }
    return handleErrorSync(
      err,
      https,
      rt,
      hooks.onError.length > 0 && hooks.reportsErrors,
      req,
      ictx,
      cr.headers,
    )
  }
  if (hooks.onError.length === 0) return emit()
  const resolved = ctx ?? applyCtxOverride(booted.hasStaticCtx ? { ...booted.staticCtx } : {}, req)
  const p = runHookChain(
    hooks.onError,
    { req, ctx: resolved, error: err, route: cr.route },
    "hyper: onError hook failed",
  )
  return p ? p.then(emit) : emit()
}

function failLifecycle(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  req: Request,
  https: boolean,
  booted: BootedState,
  ctx: AppContext | undefined,
  err: unknown,
  ictx?: RequestContext,
): Response | Promise<Response> {
  const e =
    err instanceof SchemaValidationError && err.status !== cr.validationErrorStatus
      ? new SchemaValidationError(err.issues, cr.validationErrorStatus)
      : err
  const onVal = rt.onValidationError
  if (
    onVal !== undefined &&
    (e instanceof SchemaValidationError ||
      (e instanceof HyperError &&
        e.code !== undefined &&
        INPUT_ERROR_CODES.includes(`|${e.code}|`)))
  ) {
    const resolved =
      ctx ?? applyCtxOverride(booted.hasStaticCtx ? { ...booted.staticCtx } : {}, req)
    return (async () => {
      let mapped: HyperError | Response | undefined
      try {
        mapped = await onVal({ error: e, req, ctx: resolved, route: cr.route })
      } catch (hookErr) {
        console.error("hyper: onValidationError failed", hookErr)
      }
      if (mapped instanceof Response) {
        const sanitized = new HyperError({
          status: mapped.status,
          code: "validation_failed",
          message: "Request failed validation.",
        })
        return finishError(rt, cr, req, https, booted, resolved, sanitized, ictx, mapped)
      }
      return finishError(
        rt,
        cr,
        req,
        https,
        booted,
        resolved,
        mapped instanceof HyperError ? mapped : e,
        ictx,
      )
    })()
  }
  return finishError(rt, cr, req, https, booted, ctx, e, ictx)
}

function finishLifecycleOut(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  req: Request,
  https: boolean,
  booted: BootedState,
  ctx: AppContext,
  ictx: RequestContext,
  out: HandlerReturn,
): Response | Promise<Response> {
  try {
    const after = rt.hooks.after
    if (after.length === 0) return finalizeOutput(out, https, rt, cr, ictx)
    let res = coerce(out)
    if (ictx.hasResponseSideEffects) res = ictx.applyResponseSideEffects(res)
    const p = runHookChain(after, { req, ctx, res, route: cr.route })
    if (p) {
      return p.then(
        () => {
          const final = finalize(res, https, rt, cr.headers)
          ictx.flushDeferred(rt.trackDeferred)
          return final
        },
        (e) => failLifecycle(rt, cr, req, https, booted, ctx, e, ictx),
      )
    }
    const final = finalize(res, https, rt, cr.headers)
    ictx.flushDeferred(rt.trackDeferred)
    return final
  } catch (e) {
    return failLifecycle(rt, cr, req, https, booted, ctx, e, ictx)
  }
}

function settleHandlerInLifecycle(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  req: Request,
  https: boolean,
  booted: BootedState,
  ctx: AppContext,
  ictx: RequestContext,
  out: HandlerReturn | Promise<HandlerReturn>,
): Response | Promise<Response> {
  const result = isThenable<HandlerReturn>(out)
    ? Promise.resolve(out).then(
        (v) => finishLifecycleOut(rt, cr, req, https, booted, ctx, ictx, v),
        (e) => failLifecycle(rt, cr, req, https, booted, ctx, e, ictx),
      )
    : finishLifecycleOut(rt, cr, req, https, booted, ctx, ictx, out)
  if (cr.timeoutMs > 0 && isThenable<Response>(result)) {
    return withTimeout(result, cr.timeoutMs).catch((e) =>
      failLifecycle(rt, cr, req, https, booted, ctx, e, ictx),
    )
  }
  return result
}

function buildInputContext(
  cr: PreparedRoute,
  req: Request,
  resolvedParams: Record<string, string>,
  ctx: AppContext,
  booted: BootedState,
  resolvedBody: unknown,
  resolvedQuery: unknown,
  resolvedHeaders: unknown,
): RequestContext {
  // Defer `limitReq()` until all schemas succeed so an async handoff never double-locks `req.body`.
  const effReq = cr.rawBody && cr.body !== null ? cr.body.limitReq(req, cr.bodyLimitBytes) : req
  const ictx = new RequestContext(
    effReq,
    resolvedParams,
    ctx,
    resolvedBody,
    ctx !== booted.staticCtx ? ctx : undefined,
  )
  if (cr.route.query) ictx.setParsedQuery(resolvedQuery)
  if (cr.route.headers) ictx.setParsedHeaders(resolvedHeaders)
  return ictx
}

async function runInputsAsync(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  booted: BootedState,
  ctx: AppContext,
  socketFramed: boolean,
  preParams: unknown = INPUT_UNSET,
  preQuery: unknown = INPUT_UNSET,
  preHeaders: unknown = INPUT_UNSET,
): Promise<Response> {
  let activeIctx: RequestContext | undefined
  const runBody = async (): Promise<Response> => {
    const r = cr.route
    const resolvedParams = (
      preParams !== INPUT_UNSET
        ? await preParams
        : r.params
          ? await parseStandardSync(r.params, params)
          : params
    ) as Record<string, string>
    const resolvedQuery =
      preQuery !== INPUT_UNSET
        ? await preQuery
        : r.query
          ? await parseQuerySync(r.query["~standard"], parseQueryFromRawUrl(req.url))
          : undefined
    let resolvedBody: unknown
    if (!cr.rawBody && cr.body !== null) {
      const raw = await cr.body.parseBody(req, {
        maxBytes: cr.bodyLimitBytes,
        rejectProtoKeys: rt.rejectProtoKeys,
        maxJsonDepth: rt.maxJsonDepth,
        socketFramed,
        coerceFormData: !!r.body,
      })
      resolvedBody = r.body ? await parseStandardSync(r.body, raw) : raw
    }
    const resolvedHeaders =
      preHeaders !== INPUT_UNSET
        ? await preHeaders
        : r.headers
          ? await parseStandardSync(r.headers, readHeadersMap(req))
          : undefined
    const ictx = buildInputContext(
      cr,
      req,
      resolvedParams,
      ctx,
      booted,
      resolvedBody,
      resolvedQuery,
      resolvedHeaders,
    )
    activeIctx = ictx
    return finishLifecycleOut(rt, cr, req, https, booted, ctx, ictx, await cr.handler(ictx))
  }
  try {
    const p = runBody()
    return await (cr.timeoutMs > 0 ? withTimeout(p, cr.timeoutMs) : p)
  } catch (e) {
    return failLifecycle(rt, cr, req, https, booted, ctx, e, activeIctx)
  }
}

function runBodyAndHandler(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  booted: BootedState,
  ctx: AppContext,
  socketFramed: boolean,
): Response | Promise<Response> {
  let ictx: RequestContext | undefined
  try {
    const r = cr.route
    if (socketFramed && cr.body !== null && !cr.rawBody && !r.params && !r.query && !r.headers) {
      const fast = cr.body.lifecycleJsonPost(
        cr,
        params,
        req,
        rt,
        ctx,
        (doneIctx, out) => finishLifecycleOut(rt, cr, req, https, booted, ctx, doneIctx, out),
        (e, errIctx) => failLifecycle(rt, cr, req, https, booted, ctx, e, errIctx),
        ctx !== booted.staticCtx,
      )
      if (fast !== null) return fast
    }

    if (cr.hasInput) {
      if (!cr.rawBody && cr.body !== null) {
        return runInputsAsync(rt, cr, params, req, https, booted, ctx, socketFramed)
      }
      const pRes = r.params ? parseStandardSync(r.params, params) : params
      const qRes =
        !isThenable(pRes) && cr.queryStandard !== null
          ? parseQuerySync(cr.queryStandard, parseQueryFromRawUrl(req.url))
          : INPUT_UNSET
      const hRes =
        !isThenable(pRes) && !isThenable(qRes) && r.headers
          ? parseStandardSync(r.headers, readHeadersMap(req))
          : INPUT_UNSET
      if (isThenable(pRes) || isThenable(qRes) || isThenable(hRes)) {
        return runInputsAsync(
          rt,
          cr,
          params,
          req,
          https,
          booted,
          ctx,
          socketFramed,
          pRes,
          qRes,
          hRes,
        )
      }
      ictx = buildInputContext(
        cr,
        req,
        pRes as Record<string, string>,
        ctx,
        booted,
        undefined,
        qRes,
        hRes,
      )
    } else {
      ictx = new RequestContext(
        req,
        params,
        ctx,
        undefined,
        ctx !== booted.staticCtx ? ctx : undefined,
      )
    }

    return settleHandlerInLifecycle(rt, cr, req, https, booted, ctx, ictx, cr.handler(ictx))
  } catch (e) {
    return failLifecycle(rt, cr, req, https, booted, ctx, e, ictx)
  }
}

function runBeforeAndBody(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  booted: BootedState,
  ctx: AppContext,
  socketFramed: boolean,
  startIdx = 0,
): Response | Promise<Response> {
  const hooks = rt.hooks.before
  if (startIdx < hooks.length) {
    const arg = { req, ctx, route: cr.route, params }
    try {
      for (let i = startIdx; i < hooks.length; i++) {
        const r = hooks[i]!(arg)
        if (r instanceof Response) return finalize(r, https, rt, cr.headers)
        if (isThenable<void | Response | undefined>(r)) {
          return Promise.resolve(r).then(
            (short) =>
              short instanceof Response
                ? finalize(short, https, rt, cr.headers)
                : runBeforeAndBody(rt, cr, params, req, https, booted, ctx, socketFramed, i + 1),
            (e) => failLifecycle(rt, cr, req, https, booted, ctx, e),
          )
        }
      }
    } catch (e) {
      return failLifecycle(rt, cr, req, https, booted, ctx, e)
    }
  }
  return runBodyAndHandler(rt, cr, params, req, https, booted, ctx, socketFramed)
}

/**
 * Sync-first, single-frame full request lifecycle (derive -> before -> schema/body -> handler -> after -> finalize).
 * Allocates zero Promises and zero closures on synchronous routes, and one Promise on socket-framed JSON POSTs.
 */
export function dispatchLifecycle(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  booted: BootedState,
  socketFramed = false,
): Response | Promise<Response> {
  const { hooks } = rt
  const derives = hooks.derive
  let ctx: AppContext = booted.staticCtx
  try {
    if (derives.length > 0 || hooks.hasLifecycle || hasContextOverrides()) {
      const rec: Record<string, unknown> = booted.hasStaticCtx ? { ...booted.staticCtx } : {}
      const dCtx = overlayRequestContext(toAppContext(rec), req)
      ctx = dCtx
      if (derives.length > 0) {
        const deriveArgs = {
          ctx: dCtx,
          env: (dCtx as AppContext & { env?: unknown }).env ?? booted.env,
          req,
        }
        for (let i = 0; i < derives.length; i++) {
          const added = derives[i]!(deriveArgs)
          if (isThenable<object>(added)) {
            return (async () => {
              let resolved: AppContext
              try {
                const first = await added
                if (first && typeof first === "object") Object.assign(rec, first)
                for (let j = i + 1; j < derives.length; j++) {
                  const next = await derives[j]!(deriveArgs)
                  if (next && typeof next === "object") Object.assign(rec, next)
                }
                resolved = hasContextOverrides() ? applyCtxOverride(rec, req) : dCtx
              } catch (e) {
                return failLifecycle(rt, cr, req, https, booted, dCtx, e)
              }
              return runBeforeAndBody(rt, cr, params, req, https, booted, resolved, socketFramed)
            })()
          }
          if (added && typeof added === "object") Object.assign(rec, added)
        }
      }
      ctx = hasContextOverrides() ? applyCtxOverride(rec, req) : dCtx
    }
  } catch (e) {
    return failLifecycle(rt, cr, req, https, booted, ctx, e)
  }
  return runBeforeAndBody(rt, cr, params, req, https, booted, ctx, socketFramed)
}

export function finalize(
  res: Response,
  https: boolean,
  rt: RuntimeConfig,
  overrides: Record<string, string> | null = null,
): Response {
  if (!rt.useHeaders) {
    if (overrides === null) return stripServerHeader(res)
    // Route meta headers (e.g. `Deprecation`, `Sunset`) are contract, not policy,
    // so they still apply when baseline security headers are off.
    return applyHeaderOverrides(res, overrides)
  }
  const emitHsts = https && rt.emitHsts
  return applyDefaultHeadersDirect(res, https, emitHsts, overrides ?? undefined)
}

export const BUN_BODY_LIMIT = "Request body exceeded maxRequestBodySize"

function formatHyperError(err: HyperError, rt: RuntimeConfig, req: Request | undefined): Response {
  try {
    return rt.formatError!(err, req)
  } catch (fmtErr) {
    console.error("hyper: formatError failed", fmtErr)
    return errorResponse(asHyperError(fmtErr))
  }
}

export function handleErrorSync(
  e: unknown,
  https: boolean,
  rt: RuntimeConfig,
  alreadyReported = false,
  req?: Request,
  ictx?: RequestContext,
  extraHeaders: Record<string, string> | null = null,
): Response {
  let err: HyperError
  if (e instanceof HyperError) {
    err = e
  } else if (e instanceof SchemaValidationError) {
    err = new HyperError({
      status: e.status,
      code: "validation_failed",
      message: "Request failed validation.",
      details: { issues: e.issues.map((i) => ({ path: issuePath(i), message: i.message })) },
    })
  } else if (e instanceof Error && e.message === BUN_BODY_LIMIT) {
    err = new HyperError({
      status: 413,
      code: "body_too_large",
      message: "Request body exceeds the server's limit.",
    })
  } else {
    err = asHyperError(e)
    if (!alreadyReported) console.error("hyper: unhandled error", e)
  }
  const res =
    rt.formatError === undefined
      ? Response.json(
          err.toJSON(),
          rt.useHeaders
            ? secureJsonInitForStatus(err.status, https && rt.emitHsts)
            : jsonInitForStatus(err.status),
        )
      : finalize(formatHyperError(err, rt, req), https, rt)
  ictx?.flushDeferred(rt.trackDeferred)
  return extraHeaders !== null ? applyHeaderOverrides(res, extraHeaders) : res
}

/** Client-safe `503 Service Unavailable` response while startup/boot is pending or retrying. */
export function bootUnavailableResponse(
  https: boolean,
  rt: RuntimeConfig,
  req: Request | undefined,
  retryUntilMs: number,
): Response {
  const retryAfter = String(Math.max(1, Math.ceil((retryUntilMs - Date.now()) / 1000)))
  return handleErrorSync(
    new HyperError({ status: 503, code: "service_unavailable", message: "Service unavailable." }),
    https,
    rt,
    true,
    req,
    undefined,
    { "retry-after": retryAfter },
  )
}

export function rejectOverrideIfNeeded(
  req: Request,
  rawUrl: string,
  qIdx: number,
  https: boolean,
  rt: RuntimeConfig,
  headers: Headers = req.headers,
): Response | null {
  const which =
    findMethodOverrideHeader(headers) ??
    (qIdx >= 0 && urlHasQueryKey(rawUrl, qIdx, "_method") ? "_method" : null)
  if (which === null) return null
  return handleErrorSync(
    new HyperError({
      status: 400,
      code: "method_override_rejected",
      message: `Hyper refuses to honor method override via '${which}'.`,
    }),
    https,
    rt,
    true,
    req,
  )
}

export function noRouteResponse(
  method: string,
  pathname: string,
  allow: string | null,
  https: boolean,
  rt: RuntimeConfig,
  req: Request,
): Response {
  if (allow !== null && method === "OPTIONS") {
    return finalize(new Response(null, { status: 204, headers: { allow } }), https, rt)
  }
  const err =
    allow === null
      ? new HyperError({
          status: 404,
          ...(rt.formatError !== undefined && { code: "not_found" }),
          message: `No route for ${method} ${pathname}`,
        })
      : new HyperError({
          status: 405,
          code: "method_not_allowed",
          message: `${method} is not supported for ${pathname}. Allowed: ${allow}.`,
        })
  const res = handleErrorSync(err, https, rt, true, req)
  return allow !== null && !res.headers.has("allow")
    ? withMutableHeaders(res, (h) => h.set("allow", allow))
    : res
}
