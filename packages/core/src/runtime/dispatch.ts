/**
 * Request dispatch pipeline, response finalization, and client-safe error mapping
 * shared between `app.ts` and `bun-routes.ts`.
 */

import {
  INIT_404_MINIMAL,
  coerce,
  errorResponse,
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
  toAppContext,
} from "../types.ts"
import { RequestContext, getRequestContextOverride, hasContextOverrides } from "./context.ts"
import type { BootedState, CompiledHooks } from "./plugins.ts"

export class RuntimeConfig {
  readonly useHeaders: boolean
  readonly rejectMethodOverride: boolean
  /** Resolved once per app revision: `headers` on, HSTS env matched, and not opted out. */
  readonly emitHsts: boolean
  readonly rejectProtoKeys: boolean
  readonly maxJsonDepth: number
  readonly checkUrl: boolean
  readonly hooks: CompiledHooks
  readonly formatError: ErrorFormatter | undefined

  constructor(
    useHeaders: boolean,
    rejectMethodOverride: boolean,
    emitHsts: boolean,
    rejectProtoKeys: boolean,
    maxJsonDepth: number,
    hooks: CompiledHooks,
    formatError: ErrorFormatter | undefined,
  ) {
    this.useHeaders = useHeaders
    this.rejectMethodOverride = rejectMethodOverride
    this.emitHsts = emitHsts
    this.rejectProtoKeys = rejectProtoKeys
    this.maxJsonDepth = maxJsonDepth
    this.checkUrl = rejectMethodOverride || emitHsts
    this.hooks = hooks
    this.formatError = formatError
  }
}

export function createRuntimeConfig(
  s: SecurityDefaults,
  hooks: CompiledHooks,
  formatError: ErrorFormatter | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): RuntimeConfig {
  const emitHsts = s.headers && s.hstsEnv !== false && (nodeEnv ?? "development") === s.hstsEnv
  return new RuntimeConfig(
    s.headers,
    s.rejectMethodOverride,
    emitHsts,
    s.rejectProtoKeys,
    s.maxJsonDepth,
    hooks,
    formatError,
  )
}

export const hasBody = (method: string): boolean =>
  method !== "GET" && method !== "HEAD" && method !== "OPTIONS"

export class PreparedRoute {
  readonly route: Route
  readonly method: HttpMethod
  readonly path: string
  readonly handler: RouteHandler
  readonly body: BodyRuntime | null
  readonly hasInput: boolean
  readonly timeoutMs: number
  readonly bodyLimitBytes: number
  readonly rawBody: boolean
  readonly headers: Record<string, string> | null
  readonly queryStandard: StandardSchemaV1Props<unknown, unknown> | null
  readonly bodyStandard: StandardSchemaV1Props<unknown, unknown> | null

  constructor(
    route: Route,
    body: BodyRuntime | null,
    rawBody: boolean,
    timeoutMs: number,
    bodyLimitBytes: number,
  ) {
    this.route = route
    this.method = route.method
    this.path = route.path
    this.handler = route.handler
    this.body = body
    this.hasInput = !!(route.params || route.query || route.body || route.headers || body)
    this.timeoutMs = timeoutMs
    this.bodyLimitBytes = bodyLimitBytes
    this.rawBody = rawBody
    this.headers = route.meta.headers ?? null
    this.queryStandard = route.query ? route.query["~standard"] : null
    this.bodyStandard = route.body ? route.body["~standard"] : null
  }
}

export function prepareRoute(route: Route, security: SecurityDefaults): PreparedRoute {
  const body = hasBody(route.method) ? (route.capabilities?.body ?? null) : null
  const rawBody = route.meta.rawBody === true
  if (rawBody && route.body !== undefined) {
    throw new Error(
      `hyper: ${route.method} ${route.path} has both \`rawBody\` and a body schema; remove one.`,
    )
  }
  return new PreparedRoute(
    route,
    body,
    rawBody,
    typeof route.meta.timeoutMs === "number" ? route.meta.timeoutMs : security.requestTimeoutMs,
    route.meta.bodyLimitBytes ?? security.bodyLimitBytes,
  )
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
      const headers = ictx.takeHeadersForResponse(base, "text/plain; charset=utf-8")
      if (headers !== null) return new Response(v, { headers })
    }
    return new Response(v, rt.useHeaders ? initSecureText200(emitHsts) : initText200())
  }
  if (v !== null && typeof v === "object" && isPlainJsonValue(v)) {
    if (hasSideEffects) {
      const base = rt.useHeaders ? prebakedSecureJsonHeaders(emitHsts) : prebakedJsonHeaders()
      const headers = ictx.takeHeadersForResponse(base)
      if (headers !== null) return Response.json(v, { headers })
    }
    return rt.useHeaders ? Response.json(v, initSecureJson200(emitHsts)) : Response.json(v)
  }
  return null
}

function finalizeOutput(
  v: HandlerReturn,
  https: boolean,
  rt: RuntimeConfig,
  cr: PreparedRoute,
  ictx: RequestContext | undefined,
): Response {
  const fast = tryFastOutput(v, https, rt, cr, ictx)
  if (fast !== null) return fast
  const res = finalize(coerce(v), https, rt, cr.headers)
  return ictx !== undefined ? ictx.applyResponseSideEffects(res) : res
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
  if (!isThenable<HandlerReturn>(out)) return finalizeOutput(out, https, rt, cr, ictx)
  return settle(
    out,
    applyTimeout ? cr.timeoutMs : 0,
    (v) => finalizeOutput(v, https, rt, cr, ictx),
    (e) => handleErrorSync(e, https, rt, false, req),
  )
}

function applyCtxOverride(rec: Record<string, unknown>, req: Request): AppContext {
  const override = getRequestContextOverride(req)
  if (override !== undefined) Object.assign(rec, override)
  return toAppContext(rec)
}

function readHeadersMap(req: Request): Record<string, string> {
  const h: Record<string, string> = {}
  req.headers.forEach((v, k) => {
    h[k] = v
  })
  return h
}

async function runOnErrorAsync(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  req: Request,
  https: boolean,
  ctx: AppContext,
  err: unknown,
  startIdx: number,
  pending: PromiseLike<void>,
): Promise<Response> {
  const { hooks } = rt
  try {
    await pending
  } catch (e) {
    console.error("hyper: onError hook failed", e)
  }
  for (let i = startIdx; i < hooks.onError.length; i++) {
    try {
      await hooks.onError[i]!({ req, ctx, error: err, route: cr.route })
    } catch (e) {
      console.error("hyper: onError hook failed", e)
    }
  }
  return handleErrorSync(err, https, rt, hooks.reportsErrors, req)
}

function failLifecycle(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  req: Request,
  https: boolean,
  booted: BootedState,
  ctx: AppContext | undefined,
  err: unknown,
): Response | Promise<Response> {
  const { hooks } = rt
  if (hooks.onError.length === 0) return handleErrorSync(err, https, rt, false, req)
  const resolved = ctx ?? applyCtxOverride(booted.hasStaticCtx ? { ...booted.staticCtx } : {}, req)
  for (let i = 0; i < hooks.onError.length; i++) {
    try {
      const r = hooks.onError[i]!({ req, ctx: resolved, error: err, route: cr.route })
      if (isThenable<void>(r)) {
        return runOnErrorAsync(rt, cr, req, https, resolved, err, i + 1, r)
      }
    } catch (e) {
      console.error("hyper: onError hook failed", e)
    }
  }
  return handleErrorSync(err, https, rt, hooks.reportsErrors, req)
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
  socketFramed: boolean,
): Response | Promise<Response> {
  try {
    const after = rt.hooks.after
    const bare = after.length === 0 && cr.headers === null && !ictx.hasResponseSideEffects
    let res: Response
    if (!ictx.hasResponseSideEffects) {
      if (typeof out === "string") {
        if (bare) {
          return rt.useHeaders
            ? new Response(out, initSecureText200(https && rt.emitHsts))
            : socketFramed
              ? new Response(out)
              : new Response(out, initText200())
        }
        res = new Response(out, initText200())
      } else if (out !== null && typeof out === "object" && isPlainJsonValue(out)) {
        if (bare) {
          return rt.useHeaders
            ? Response.json(out, initSecureJson200(https && rt.emitHsts))
            : Response.json(out)
        }
        res = Response.json(out)
      } else {
        res = coerce(out)
      }
    } else if (after.length === 0 && cr.headers === null) {
      const emitHsts = https && rt.emitHsts
      if (typeof out === "string") {
        const base = rt.useHeaders ? prebakedSecureTextHeaders(emitHsts) : prebakedTextHeaders()
        const headers = ictx.takeHeadersForResponse(base, "text/plain; charset=utf-8")
        if (headers !== null) return new Response(out, { headers })
      } else if (out !== null && typeof out === "object" && isPlainJsonValue(out)) {
        const base = rt.useHeaders ? prebakedSecureJsonHeaders(emitHsts) : prebakedJsonHeaders()
        const headers = ictx.takeHeadersForResponse(base)
        if (headers !== null) return Response.json(out, { headers })
      }
      res = ictx.applyResponseSideEffects(coerce(out))
    } else {
      res = ictx.applyResponseSideEffects(coerce(out))
    }
    for (let i = 0; i < after.length; i++) {
      const r = after[i]!({ req, ctx, res, route: cr.route })
      if (isThenable<void>(r)) {
        return (async () => {
          try {
            await r
            for (let j = i + 1; j < after.length; j++) {
              await after[j]!({ req, ctx, res, route: cr.route })
            }
            return finalize(res, https, rt, cr.headers)
          } catch (e) {
            return failLifecycle(rt, cr, req, https, booted, ctx, e)
          }
        })()
      }
    }
    return finalize(res, https, rt, cr.headers)
  } catch (e) {
    return failLifecycle(rt, cr, req, https, booted, ctx, e)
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
  socketFramed: boolean,
): Response | Promise<Response> {
  if (!isThenable<HandlerReturn>(out)) {
    const finished = finishLifecycleOut(rt, cr, req, https, booted, ctx, ictx, out, socketFramed)
    if (cr.timeoutMs > 0 && isThenable<Response>(finished)) {
      return withTimeout(finished, cr.timeoutMs).catch((e) =>
        failLifecycle(rt, cr, req, https, booted, ctx, e),
      )
    }
    return finished
  }
  const combined = Promise.resolve(out).then(
    (v) => finishLifecycleOut(rt, cr, req, https, booted, ctx, ictx, v, socketFramed),
    (e) => failLifecycle(rt, cr, req, https, booted, ctx, e),
  )
  return cr.timeoutMs > 0
    ? withTimeout(combined, cr.timeoutMs).catch((e) =>
        failLifecycle(rt, cr, req, https, booted, ctx, e),
      )
    : combined
}

/** Async continuation for lifecycle routes when derive, before, schemas, body, or handler suspend. */
export async function dispatchLifecycleAsync(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  booted: BootedState,
  socketFramed: boolean,
  rec: Record<string, unknown>,
  ctx: AppContext | undefined,
  deriveStart: number,
  pendingDerive: PromiseLike<object> | undefined,
  beforeStart: number,
  pendingBefore: PromiseLike<void> | undefined,
  inputStage: 0 | 1 | 2 | 3 = 0,
  parsedParams?: unknown,
  parsedQuery?: unknown,
  parsedHeaders?: unknown,
): Promise<Response> {
  try {
    const { hooks } = rt
    if (ctx === undefined) {
      if (pendingDerive !== undefined) {
        const val = await pendingDerive
        if (val && typeof val === "object") Object.assign(rec, val)
      }
      for (let i = deriveStart; i < hooks.derive.length; i++) {
        const added = await hooks.derive[i]!({ ctx: toAppContext(rec), env: booted.env, req })
        if (added && typeof added === "object") Object.assign(rec, added)
      }
      ctx = hasContextOverrides() ? applyCtxOverride(rec, req) : toAppContext(rec)
    }
    if (pendingBefore !== undefined) await pendingBefore
    for (let i = beforeStart; i < hooks.before.length; i++) {
      await hooks.before[i]!({ req, ctx, route: cr.route })
    }
    const resolvedCtx = ctx
    const runBody = async (): Promise<Response> => {
      const r = cr.route
      const resolvedParams =
        inputStage >= 1
          ? ((await parsedParams) as Record<string, string>)
          : r.params
            ? ((await parseStandardSync(r.params, params)) as Record<string, string>)
            : params
      const effReq = cr.rawBody && cr.body !== null ? cr.body.limitReq(req, cr.bodyLimitBytes) : req
      const ictx = new RequestContext(effReq, resolvedParams, resolvedCtx, undefined, resolvedCtx)
      if (r.query) {
        ictx.setParsedQuery(
          inputStage >= 2
            ? await parsedQuery
            : await parseQuerySync(r.query["~standard"], parseQueryFromRawUrl(req.url)),
        )
      }
      if (!cr.rawBody && cr.body !== null) {
        const raw = await cr.body.parseBody(req, {
          maxBytes: cr.bodyLimitBytes,
          rejectProtoKeys: rt.rejectProtoKeys,
          maxJsonDepth: rt.maxJsonDepth,
          socketFramed,
        })
        ictx.body = r.body ? await parseStandardSync(r.body, raw) : raw
      }
      if (r.headers) {
        ictx.setParsedHeaders(
          inputStage >= 3
            ? await parsedHeaders
            : await parseStandardSync(r.headers, readHeadersMap(req)),
        )
      }
      const out = await cr.handler(ictx)
      return finishLifecycleOut(rt, cr, req, https, booted, resolvedCtx, ictx, out, socketFramed)
    }
    const p = runBody()
    return await (cr.timeoutMs > 0 ? withTimeout(p, cr.timeoutMs) : p)
  } catch (e) {
    return failLifecycle(rt, cr, req, https, booted, ctx, e)
  }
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
  const rec: Record<string, unknown> = booted.hasStaticCtx ? { ...booted.staticCtx } : {}
  let ctx: AppContext | undefined
  try {
    // 1. Derive hooks (sync-first)
    for (let i = 0; i < derives.length; i++) {
      const added = derives[i]!({ ctx: toAppContext(rec), env: booted.env, req })
      if (isThenable<object>(added)) {
        return dispatchLifecycleAsync(
          rt,
          cr,
          params,
          req,
          https,
          booted,
          socketFramed,
          rec,
          undefined,
          i + 1,
          added,
          0,
          undefined,
        )
      }
      if (added && typeof added === "object") Object.assign(rec, added)
    }
    ctx = hasContextOverrides() ? applyCtxOverride(rec, req) : toAppContext(rec)

    // 2. Before hooks (sync-first)
    const before = hooks.before
    for (let i = 0; i < before.length; i++) {
      const r = before[i]!({ req, ctx, route: cr.route })
      if (isThenable<void>(r)) {
        return dispatchLifecycleAsync(
          rt,
          cr,
          params,
          req,
          https,
          booted,
          socketFramed,
          rec,
          ctx,
          derives.length,
          undefined,
          i + 1,
          r,
        )
      }
    }

    // 3. Socket-framed JSON POST fast path (single native `req.json()` Promise)
    const r = cr.route
    if (socketFramed && cr.body !== null && !cr.rawBody && !r.params && !r.query && !r.headers) {
      const resolvedCtx = ctx
      const fast = cr.body.lifecycleJsonPost(
        cr,
        params,
        req,
        rt,
        resolvedCtx,
        (ictx, out) => finishLifecycleOut(rt, cr, req, https, booted, resolvedCtx, ictx, out, true),
        (e) => failLifecycle(rt, cr, req, https, booted, resolvedCtx, e),
      )
      if (fast !== null) return fast
    }

    // 4. Route inputs + handler (sync-first when no async body/schema is needed)
    let ictx: RequestContext
    if (cr.hasInput) {
      if (!cr.rawBody && cr.body !== null) {
        return dispatchLifecycleAsync(
          rt,
          cr,
          params,
          req,
          https,
          booted,
          socketFramed,
          rec,
          ctx,
          derives.length,
          undefined,
          before.length,
          undefined,
        )
      }
      const pRes = r.params ? parseStandardSync(r.params, params) : params
      if (isThenable(pRes)) {
        return dispatchLifecycleAsync(
          rt,
          cr,
          params,
          req,
          https,
          booted,
          socketFramed,
          rec,
          ctx,
          derives.length,
          undefined,
          before.length,
          undefined,
          1,
          pRes,
        )
      }
      let hasParsedQuery = false
      let parsedQuery: unknown
      if (cr.queryStandard !== null) {
        const q = parseQuerySync(cr.queryStandard, parseQueryFromRawUrl(req.url))
        if (isThenable(q)) {
          return dispatchLifecycleAsync(
            rt,
            cr,
            params,
            req,
            https,
            booted,
            socketFramed,
            rec,
            ctx,
            derives.length,
            undefined,
            before.length,
            undefined,
            2,
            pRes,
            q,
          )
        }
        hasParsedQuery = true
        parsedQuery = q
      }
      let hasParsedHeaders = false
      let parsedHeaders: unknown
      if (r.headers) {
        const h = parseStandardSync(r.headers, readHeadersMap(req))
        if (isThenable(h)) {
          return dispatchLifecycleAsync(
            rt,
            cr,
            params,
            req,
            https,
            booted,
            socketFramed,
            rec,
            ctx,
            derives.length,
            undefined,
            before.length,
            undefined,
            3,
            pRes,
            parsedQuery,
            h,
          )
        }
        hasParsedHeaders = true
        parsedHeaders = h
      }
      // Defer `limitReq()` until all sync schemas succeed so an async handoff never double-locks `req.body`.
      const effReq = cr.rawBody && cr.body !== null ? cr.body.limitReq(req, cr.bodyLimitBytes) : req
      ictx = new RequestContext(effReq, pRes as Record<string, string>, ctx, undefined, ctx)
      if (hasParsedQuery) ictx.setParsedQuery(parsedQuery)
      if (hasParsedHeaders) ictx.setParsedHeaders(parsedHeaders)
    } else {
      ictx = new RequestContext(req, params, ctx, undefined, ctx)
    }

    const out = cr.handler(ictx)
    if (
      !isThenable<HandlerReturn>(out) &&
      hooks.after.length === 0 &&
      cr.headers === null &&
      !ictx.hasResponseSideEffects
    ) {
      if (typeof out === "string") {
        return rt.useHeaders
          ? new Response(out, initSecureText200(https && rt.emitHsts))
          : socketFramed
            ? new Response(out)
            : new Response(out, initText200())
      }
      if (out !== null && typeof out === "object" && isPlainJsonValue(out)) {
        return rt.useHeaders
          ? Response.json(out, initSecureJson200(https && rt.emitHsts))
          : Response.json(out)
      }
    }
    return settleHandlerInLifecycle(rt, cr, req, https, booted, ctx, ictx, out, socketFramed)
  } catch (e) {
    return failLifecycle(rt, cr, req, https, booted, ctx, e)
  }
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

function setHeaderImmutableSafe(res: Response, name: string, value: string): Response {
  try {
    res.headers.set(name, value)
    return res
  } catch {
    const headers = new Headers(res.headers)
    headers.set(name, value)
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }
}

export const BUN_BODY_LIMIT = "Request body exceeded maxRequestBodySize"

function formatHyperError(err: HyperError, rt: RuntimeConfig, req: Request | undefined): Response {
  if (rt.formatError === undefined) {
    return errorResponse(err)
  }
  try {
    return rt.formatError(err, req)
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
): Response {
  let err: HyperError
  if (e instanceof HyperError) {
    err = e
  } else if (e instanceof SchemaValidationError) {
    err = new HyperError({
      status: 400,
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
  if (rt.formatError === undefined) {
    return Response.json(
      err.toJSON(),
      rt.useHeaders
        ? secureJsonInitForStatus(err.status, https && rt.emitHsts)
        : jsonInitForStatus(err.status),
    )
  }
  return finalize(formatHyperError(err, rt, req), https, rt)
}

/** Client-safe `503 Service Unavailable` response while startup/boot is pending or retrying. */
export function bootUnavailableResponse(
  https: boolean,
  rt: RuntimeConfig,
  req: Request | undefined,
  retryUntilMs: number,
): Response {
  const res = handleErrorSync(
    new HyperError({ status: 503, code: "service_unavailable", message: "Service unavailable." }),
    https,
    rt,
    true,
    req,
  )
  return setHeaderImmutableSafe(
    res,
    "retry-after",
    String(Math.max(1, Math.ceil((retryUntilMs - Date.now()) / 1000))),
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
  const notFoundMsg = allow === null ? `No route for ${method} ${pathname}` : ""
  if (allow === null && rt.formatError === undefined) {
    const body = { error: { status: 404, message: notFoundMsg } }
    return Response.json(
      body,
      rt.useHeaders ? secureJsonInitForStatus(404, https && rt.emitHsts) : INIT_404_MINIMAL,
    )
  }
  const err =
    allow === null
      ? new HyperError({
          status: 404,
          ...(rt.formatError !== undefined && { code: "not_found" }),
          message: notFoundMsg,
        })
      : new HyperError({
          status: 405,
          code: "method_not_allowed",
          message: `${method} is not supported for ${pathname}. Allowed: ${allow}.`,
        })
  let res = formatHyperError(err, rt, req)
  if (allow !== null && !res.headers.has("allow")) res = setHeaderImmutableSafe(res, "allow", allow)
  return finalize(res, https, rt)
}
