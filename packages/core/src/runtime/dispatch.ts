/**
 * Request dispatch pipeline, response finalization, and client-safe error mapping
 * shared between `app.ts` and `bun-routes.ts`.
 */

import {
  INIT_404_MINIMAL,
  coerce,
  consumePrebakedFlag,
  errorResponse,
  initJson200,
  initText200,
  isPlainJsonObject,
  jsonInitForStatus,
  prebakedJsonHeaders,
  prebakedTextHeaders,
} from "../http/response.ts"
import { parseQueryFromRawUrl, urlHasQueryKey } from "../http/url.ts"
import {
  SchemaValidationError,
  isThenable,
  issuePath,
  parseQuery,
  parseStandardSync,
} from "../schema/standard.ts"
import {
  type SecurityDefaults,
  applyDefaultHeadersDirect,
  findMethodOverrideHeader,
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
import { RequestContext, getRequestContextOverride } from "./context.ts"
import type { BootedState, CompiledHooks } from "./plugins.ts"

export interface RuntimeConfig {
  readonly useHeaders: boolean
  readonly rejectMethodOverride: boolean
  readonly hstsEnv: string | false
  readonly rejectProtoKeys: boolean
  readonly maxJsonDepth: number
  readonly checkUrl: boolean
  readonly hooks: CompiledHooks
  readonly formatError: ErrorFormatter | undefined
}

export function createRuntimeConfig(
  s: SecurityDefaults,
  hooks: CompiledHooks,
  formatError: ErrorFormatter | undefined,
): RuntimeConfig {
  return {
    useHeaders: s.headers,
    rejectMethodOverride: s.rejectMethodOverride,
    hstsEnv: s.hstsEnv,
    rejectProtoKeys: s.rejectProtoKeys,
    maxJsonDepth: s.maxJsonDepth,
    checkUrl: s.rejectMethodOverride || (s.headers && s.hstsEnv !== false),
    hooks,
    formatError,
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
  readonly hasMiddleware: boolean
  readonly timeoutMs: number
  readonly bodyLimitBytes: number
  readonly rawBody: boolean
  readonly headers: Record<string, string> | null
}

export function prepareRoute(route: Route, security: SecurityDefaults): PreparedRoute {
  const body = hasBody(route.method) ? (route.capabilities?.body ?? null) : null
  const rawBody = route.meta.rawBody === true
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
    hasMiddleware: (route.middlewareTags?.length ?? 0) > 0,
    timeoutMs:
      typeof route.meta.timeoutMs === "number" ? route.meta.timeoutMs : security.requestTimeoutMs,
    bodyLimitBytes: route.meta.bodyLimitBytes ?? security.bodyLimitBytes,
    rawBody,
    headers: route.meta.headers ?? null,
  }
}

function finalizeOutput(
  v: HandlerReturn,
  https: boolean,
  rt: RuntimeConfig,
  cr: PreparedRoute,
  ictx: RequestContext | undefined,
): Response {
  const res = finalize(coerce(v, rt.useHeaders), https, rt, cr.headers, cr.hasMiddleware)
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
): Response | Promise<Response> {
  const useHeaders = rt.useHeaders
  if (!https && cr.headers === null && !cr.hasMiddleware) {
    const hasSideEffects = ictx !== undefined && ictx.hasResponseSideEffects
    if (typeof out === "string") {
      if (hasSideEffects) {
        const headers = ictx.takeHeadersForResponse(
          useHeaders ? prebakedTextHeaders() : undefined,
          "text/plain; charset=utf-8",
        )
        if (headers !== null) return new Response(out, { headers })
      }
      return useHeaders ? new Response(out, initText200()) : new Response(out)
    }
    if (out !== null && typeof out === "object" && isPlainJsonObject(out)) {
      if (hasSideEffects) {
        const headers = ictx.takeHeadersForResponse(useHeaders ? prebakedJsonHeaders() : undefined)
        if (headers !== null) return Response.json(out, { headers })
      }
      return useHeaders ? Response.json(out, initJson200()) : Response.json(out)
    }
  }
  return isThenable<HandlerReturn>(out)
    ? settle(
        out,
        cr.timeoutMs,
        (v) => finalizeOutput(v, https, rt, cr, ictx),
        (e) => handleErrorSync(e, https, rt, false, req),
      )
    : finalizeOutput(out, https, rt, cr, ictx)
}

function applyCtxOverride(rec: Record<string, unknown>, req: Request): AppContext {
  const override = getRequestContextOverride(req)
  if (override !== undefined) Object.assign(rec, override)
  return toAppContext(rec)
}

export async function dispatchFullAsync(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  booted: BootedState,
): Promise<Response> {
  const { hooks } = rt
  let ctx: AppContext | undefined
  try {
    const rec: Record<string, unknown> = { ...booted.staticCtx }
    for (const derive of hooks.derive) {
      const added = await derive({ ctx: toAppContext(rec), env: booted.env, req })
      if (added && typeof added === "object") Object.assign(rec, added)
    }
    ctx = applyCtxOverride(rec, req)

    for (const hook of hooks.before) await hook({ req, ctx, route: cr.route })
    const run = runRouteBody(rt, cr, params, req, ctx)
    const res = cr.timeoutMs > 0 ? await withTimeout(run, cr.timeoutMs) : await run
    for (const hook of hooks.after) await hook({ req, ctx, res, route: cr.route })
    return finalize(res, https, rt, cr.headers, cr.hasMiddleware || hooks.after.length > 0)
  } catch (e) {
    if (hooks.onError.length > 0) {
      ctx ??= applyCtxOverride({ ...booted.staticCtx }, req)
      for (const hook of hooks.onError) {
        try {
          await hook({ req, ctx, error: e, route: cr.route })
        } catch (hookError) {
          console.error("hyper: onError hook failed", hookError)
        }
      }
    }
    return handleErrorSync(e, https, rt, hooks.reportsErrors, req)
  }
}

async function runRouteBody(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  ctx: AppContext,
): Promise<Response> {
  const r = cr.route
  const parsedParams = r.params
    ? ((await parseStandardSync(r.params, params)) as Record<string, string>)
    : params
  const effectiveReq =
    cr.rawBody && cr.body !== null ? cr.body.limitReq(req, cr.bodyLimitBytes) : req
  const ictx = new RequestContext(effectiveReq, parsedParams, ctx, undefined, ctx)
  if (r.query) {
    ictx.setParsedQuery(await parseQuery(r.query["~standard"], parseQueryFromRawUrl(req.url)))
  }
  if (!cr.rawBody && cr.body !== null) {
    const raw = await cr.body.parseBody(req, {
      maxBytes: cr.bodyLimitBytes,
      rejectProtoKeys: rt.rejectProtoKeys,
      maxJsonDepth: rt.maxJsonDepth,
    })
    ictx.body = r.body ? await parseStandardSync(r.body, raw) : raw
  }
  if (r.headers) {
    const h: Record<string, string> = {}
    req.headers.forEach((v, k) => {
      h[k] = v
    })
    ictx.setParsedHeaders(await parseStandardSync(r.headers, h))
  }
  return ictx.applyResponseSideEffects(coerce(await cr.handler(ictx), rt.useHeaders))
}

export function finalize(
  res: Response,
  https: boolean,
  rt: RuntimeConfig,
  overrides: Record<string, string> | null = null,
  mayMutate = true,
): Response {
  if (!rt.useHeaders) return res
  if (!mayMutate && overrides === null && !https && consumePrebakedFlag(res)) return res
  const emitHsts =
    https && rt.hstsEnv !== false && (process.env.NODE_ENV ?? "development") === rt.hstsEnv
  const resHeaders = res.headers
  if (
    overrides === null &&
    !emitHsts &&
    !resHeaders.has("server") &&
    resHeaders.has("x-content-type-options")
  ) {
    return res
  }
  return applyDefaultHeadersDirect(res, https, emitHsts, overrides ?? undefined)
}

const BUN_BODY_LIMIT = "Request body exceeded maxRequestBodySize"

function formatHyperError(
  err: HyperError,
  rt: RuntimeConfig,
  req: Request | undefined,
  useHeaders: boolean,
): Response {
  if (rt.formatError === undefined) {
    return useHeaders ? errorResponse(err) : Response.json(err.toJSON(), { status: err.status })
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
  return finalize(
    formatHyperError(err, rt, req, rt.useHeaders),
    https,
    rt,
    null,
    rt.formatError !== undefined,
  )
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
  res.headers.set("retry-after", String(Math.max(1, Math.ceil((retryUntilMs - Date.now()) / 1000))))
  return res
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
  return finalize(
    formatHyperError(
      new HyperError({
        status: 400,
        code: "method_override_rejected",
        message: `Hyper refuses to honor method override via '${which}'.`,
      }),
      rt,
      req,
      false,
    ),
    https,
    rt,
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
    if (!rt.useHeaders) return Response.json(body, INIT_404_MINIMAL)
    const res = Response.json(body, jsonInitForStatus(404))
    return https ? finalize(res, true, rt, null, false) : res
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
  const res = formatHyperError(err, rt, req, false)
  if (allow !== null && !res.headers.has("allow")) res.headers.set("allow", allow)
  return finalize(res, https, rt)
}
