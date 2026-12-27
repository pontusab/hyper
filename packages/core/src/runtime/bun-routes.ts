/**
 * Native `Bun.serve({ routes })` compiler with flat monomorphic closures
 * optimized for Bun 1.5 JIT and `bun compile` AOT.
 */

import { currentIpServer, trackServer } from "../http/client-ip.ts"
import { initSecureJson200, initSecureText200, isPlainJsonValue } from "../http/response.ts"
import { isHttpsUrl, parseQueryFromRawUrl } from "../http/url.ts"
import { isThenable, parseQuerySync, parseStandardSync } from "../schema/standard.ts"
import {
  applyDefaultHeaders,
  applyHeaderOverrides,
  stripServerHeader,
} from "../security/defaults.ts"
import {
  type AppContext,
  type BunRouteHandler,
  type BunRoutes,
  type HandlerReturn,
  type HttpMethod,
  toAppContext,
} from "../types.ts"
import { RequestContext } from "./context.ts"
import {
  type PreparedRoute,
  type RuntimeConfig,
  dispatchLifecycle,
  dispatchLifecycleAsync,
  finishOutput,
  handleErrorSync,
  rejectOverrideIfNeeded,
} from "./dispatch.ts"
import { type BootedState, applyOnResponse } from "./plugins.ts"
import { EMPTY_PARAMS, hasPathParams, isBunNativePath, shadowedPaths } from "./router.ts"

type BunReq = Request & { readonly params?: Record<string, string> }

type DispatchFn = (
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  booted: BootedState,
  socketFramed?: boolean,
) => Response | Promise<Response>

type BootForRequestFn = (
  req: Request,
  https: boolean,
  onReady: (booted: BootedState) => Response | Promise<Response>,
) => Response | Promise<Response>

function emitFastOut(
  out: HandlerReturn | Promise<HandlerReturn>,
  useHeaders: boolean,
  emitHsts: boolean,
  https: boolean,
  rt: RuntimeConfig,
  cr: PreparedRoute,
  req: Request,
  ictx: RequestContext,
): Response | Promise<Response> {
  if (!ictx.hasResponseSideEffects) {
    if (typeof out === "string") {
      return useHeaders ? new Response(out, initSecureText200(emitHsts)) : new Response(out)
    }
    if (out !== null && typeof out === "object" && isPlainJsonValue(out)) {
      return useHeaders ? Response.json(out, initSecureJson200(emitHsts)) : Response.json(out)
    }
  }
  return finishOutput(out, https, rt, cr, req, ictx)
}

function compileDirectHandler(
  cr: PreparedRoute,
  rt: RuntimeConfig,
  warmStaticCtx: AppContext | null,
  getBooted: () => BootedState | null,
  bootForRequest: BootForRequestFn,
  dispatch: DispatchFn,
  isParam: boolean,
): BunRouteHandler {
  const fn = cr.handler
  const useHeaders = rt.useHeaders
  const checkOverride = rt.rejectMethodOverride
  const emitHstsPossible = rt.emitHsts

  if (warmStaticCtx !== null && !useHeaders && !checkOverride && !emitHstsPossible) {
    return (req, server) => {
      if (server !== currentIpServer && server !== undefined) trackServer(server)
      try {
        const ictx = new RequestContext(
          req,
          isParam ? ((req as BunReq).params ?? EMPTY_PARAMS) : EMPTY_PARAMS,
          warmStaticCtx,
        )
        const out = fn(ictx)
        if (!ictx.hasResponseSideEffects) {
          if (typeof out === "string") return new Response(out)
          if (out !== null && typeof out === "object" && isPlainJsonValue(out)) {
            return Response.json(out)
          }
        }
        return finishOutput(out, false, rt, cr, req, ictx)
      } catch (e) {
        return handleErrorSync(e, false, rt)
      }
    }
  }

  return (req, server) => {
    if (server !== currentIpServer && server !== undefined) trackServer(server)
    let https = false
    if (checkOverride || emitHstsPossible) {
      const rawUrl = req.url
      if (emitHstsPossible) https = isHttpsUrl(rawUrl)
      if (checkOverride) {
        const rej = rejectOverrideIfNeeded(req, rawUrl, rawUrl.indexOf("?"), https, rt)
        if (rej !== null) return rej
      }
    }
    const params = isParam ? ((req as BunReq).params ?? EMPTY_PARAMS) : EMPTY_PARAMS
    let staticCtx = warmStaticCtx
    if (staticCtx === null) {
      const booted = getBooted()
      if (booted === null) {
        return bootForRequest(req, https, (b) => dispatch(cr, params, req, https, b, true))
      }
      if (booted.wrapScope !== undefined) return dispatch(cr, params, req, https, booted, true)
      staticCtx = booted.staticCtx
    }
    try {
      const ictx = new RequestContext(req, params, staticCtx)
      return emitFastOut(fn(ictx), useHeaders, https && emitHstsPossible, https, rt, cr, req, ictx)
    } catch (e) {
      return handleErrorSync(e, https, rt)
    }
  }
}

function compileInputGetHandler(
  cr: PreparedRoute,
  rt: RuntimeConfig,
  warm: BootedState,
  isParam: boolean,
): BunRouteHandler {
  const fn = cr.handler
  const paramsSchema = cr.route.params
  const queryStandard = cr.queryStandard
  const staticCtx = warm.staticCtx
  const useHeaders = rt.useHeaders

  return (req, server) => {
    if (server !== currentIpServer && server !== undefined) trackServer(server)
    const rawParams = isParam ? ((req as BunReq).params ?? EMPTY_PARAMS) : EMPTY_PARAMS
    try {
      const pRes = paramsSchema ? parseStandardSync(paramsSchema, rawParams) : rawParams
      if (isThenable(pRes)) {
        const rec: Record<string, unknown> = warm.hasStaticCtx ? { ...staticCtx } : {}
        return dispatchLifecycleAsync(
          rt,
          cr,
          rawParams,
          req,
          false,
          warm,
          true,
          rec,
          toAppContext(rec),
          0,
          undefined,
          0,
          undefined,
          1,
          pRes,
        )
      }
      const ictx = new RequestContext(req, pRes as Record<string, string>, staticCtx)
      if (queryStandard !== null) {
        const q = parseQuerySync(queryStandard, parseQueryFromRawUrl(req.url))
        if (isThenable(q)) {
          const rec: Record<string, unknown> = warm.hasStaticCtx ? { ...staticCtx } : {}
          return dispatchLifecycleAsync(
            rt,
            cr,
            rawParams,
            req,
            false,
            warm,
            true,
            rec,
            toAppContext(rec),
            0,
            undefined,
            0,
            undefined,
            2,
            pRes,
            q,
          )
        }
        ictx.setParsedQuery(q)
      }
      return emitFastOut(fn(ictx), useHeaders, false, false, rt, cr, req, ictx)
    } catch (e) {
      return handleErrorSync(e, false, rt)
    }
  }
}

function compileDeriveHandler(
  cr: PreparedRoute,
  rt: RuntimeConfig,
  warm: BootedState,
  isParam: boolean,
): BunRouteHandler {
  const fn = cr.handler
  const derives = rt.hooks.derive
  const env = warm.env
  const staticCtx = warm.staticCtx
  const hasStatic = warm.hasStaticCtx
  const useHeaders = rt.useHeaders

  return (req, server) => {
    if (server !== currentIpServer && server !== undefined) trackServer(server)
    const params = isParam ? ((req as BunReq).params ?? EMPTY_PARAMS) : EMPTY_PARAMS
    try {
      const rec: Record<string, unknown> = hasStatic ? { ...staticCtx } : {}
      for (let i = 0; i < derives.length; i++) {
        const added = derives[i]!({ ctx: toAppContext(rec), env, req })
        if (isThenable<object>(added)) {
          return dispatchLifecycleAsync(
            rt,
            cr,
            params,
            req,
            false,
            warm,
            true,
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
      const ctx = toAppContext(rec)
      const ictx = new RequestContext(req, params, ctx, undefined, ctx)
      return emitFastOut(fn(ictx), useHeaders, false, false, rt, cr, req, ictx)
    } catch (e) {
      return handleErrorSync(e, false, rt)
    }
  }
}

export function buildBunRoutes(
  preparedRoutes: readonly PreparedRoute[],
  rt: RuntimeConfig,
  getBooted: () => BootedState | null,
  bootForRequest: BootForRequestFn,
  dispatch: DispatchFn,
): BunRoutes {
  const map: BunRoutes = {}
  const groups = new Map<string, PreparedRoute[]>()
  for (const cr of preparedRoutes) {
    const bucket = groups.get(cr.path)
    if (bucket !== undefined) {
      if (bucket.some((b) => b.method === cr.method)) {
        throw new Error(`Duplicate route: ${cr.method} ${cr.path}`)
      }
      bucket.push(cr)
    } else {
      groups.set(cr.path, [cr])
    }
  }

  // preRoute plugins must inspect every request before routing; let Bun.serve delegate to fetch().
  if (rt.hooks.preRoute.length > 0) return map

  const warm = getBooted()
  const warmNoScope = warm !== null && warm.wrapScope === undefined ? warm : null
  const fastEligible =
    rt.formatError === undefined && !rt.hooks.hasLifecycle && rt.hooks.derive.length === 0
  const deriveOnlyEligible =
    rt.formatError === undefined && !rt.hooks.hasLifecycle && rt.hooks.derive.length > 0

  const compileVerb = (cr: PreparedRoute, isParam: boolean): BunRouteHandler => {
    if (fastEligible && !cr.hasInput && cr.headers === null) {
      return compileDirectHandler(
        cr,
        rt,
        warmNoScope !== null ? warmNoScope.staticCtx : null,
        getBooted,
        bootForRequest,
        dispatch,
        isParam,
      )
    }
    if (
      fastEligible &&
      warmNoScope !== null &&
      !rt.checkUrl &&
      cr.headers === null &&
      cr.body === null &&
      !cr.rawBody &&
      !cr.route.headers &&
      (cr.route.params !== undefined || cr.queryStandard !== null)
    ) {
      return compileInputGetHandler(cr, rt, warmNoScope, isParam)
    }
    if (
      fastEligible &&
      cr.body !== null &&
      !cr.rawBody &&
      !cr.route.params &&
      !cr.route.query &&
      !cr.route.headers
    ) {
      return cr.body.compileJsonPost(
        cr,
        rt,
        cr.bodyStandard,
        isParam,
        warmNoScope,
        getBooted,
        bootForRequest,
        dispatch,
      )
    }

    if (
      deriveOnlyEligible &&
      warmNoScope !== null &&
      !rt.checkUrl &&
      !cr.hasInput &&
      cr.headers === null
    ) {
      return compileDeriveHandler(cr, rt, warmNoScope, isParam)
    }

    if (!fastEligible && warmNoScope !== null && !rt.checkUrl) {
      return (req, server) => {
        if (server !== currentIpServer && server !== undefined) trackServer(server)
        const params = isParam ? ((req as BunReq).params ?? EMPTY_PARAMS) : EMPTY_PARAMS
        return dispatchLifecycle(rt, cr, params, req, false, warmNoScope, true)
      }
    }

    const directSync = fastEligible && !cr.hasInput
    const fn = cr.handler
    const staticCtx = warmNoScope !== null ? warmNoScope.staticCtx : undefined
    const emitHstsPossible = rt.emitHsts
    const checkOverride = rt.rejectMethodOverride
    return (req, server) => {
      if (server !== currentIpServer && server !== undefined) trackServer(server)
      let https = false
      if (checkOverride || emitHstsPossible) {
        const rawUrl = req.url
        if (emitHstsPossible) https = isHttpsUrl(rawUrl)
        if (checkOverride) {
          const rej = rejectOverrideIfNeeded(req, rawUrl, rawUrl.indexOf("?"), https, rt)
          if (rej !== null) return rej
        }
      }
      const params = isParam ? ((req as BunReq).params ?? EMPTY_PARAMS) : EMPTY_PARAMS
      if (directSync && staticCtx !== undefined) {
        try {
          const ictx = new RequestContext(req, params, staticCtx)
          return finishOutput(fn(ictx), https, rt, cr, req, ictx)
        } catch (e) {
          return handleErrorSync(e, https, rt)
        }
      }
      const booted = getBooted()
      return booted === null
        ? bootForRequest(req, https, (b) => dispatch(cr, params, req, https, b, true))
        : dispatch(cr, params, req, https, booted, true)
    }
  }

  const nativeStatic =
    warm !== null &&
    !rt.hooks.hasLifecycle &&
    rt.hooks.derive.length === 0 &&
    rt.hooks.onResponse.length === 0 &&
    !rt.checkUrl
  const shadowed = shadowedPaths(groups.keys())

  for (const [path, list] of groups) {
    if (!isBunNativePath(path) || shadowed.has(path)) continue
    const isParam = hasPathParams(path)
    const methodMap: Partial<Record<HttpMethod, Response | BunRouteHandler>> = {}
    const hasExplicitHead = list.some((cr) => cr.method === "HEAD")

    for (const cr of list) {
      const ws = cr.route.capabilities?.ws
      const staticRes = cr.route.staticResponse
      let entry: Response | BunRouteHandler =
        nativeStatic && cr.route.kind === "static" && staticRes !== undefined
          ? prepareStaticResponse(staticRes, rt.useHeaders, cr.headers)
          : compileVerb(cr, isParam)
      if (ws !== undefined && typeof entry === "function") {
        const inner = entry
        entry = (req, server) => {
          if (server !== undefined) ws.bindServer(req, server)
          return inner(req, server)
        }
      }
      if (rt.hooks.onResponse.length > 0 && typeof entry === "function") {
        const inner = entry
        entry = (req, server) => applyOnResponse(rt.hooks, req, inner(req, server))
      }
      methodMap[cr.method] = entry
      if (cr.method === "GET" && !hasExplicitHead && ws === undefined) methodMap.HEAD = entry
    }
    map[path] = methodMap
  }
  return map
}

function prepareStaticResponse(
  res: Response,
  useHeaders: boolean,
  overrides: Readonly<Record<string, string>> | null,
): Response {
  if (!useHeaders) {
    // Never mutate the caller's Response: clone only when there is work to do.
    if (overrides === null) return res.headers.has("server") ? stripServerHeader(res.clone()) : res
    return applyHeaderOverrides(res.clone(), overrides)
  }
  const copy = res.clone()
  return applyDefaultHeaders(copy, {
    https: false,
    emitHsts: false,
    ...(overrides !== null && { overrides }),
  })
}
