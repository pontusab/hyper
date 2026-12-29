/**
 * Native `Bun.serve({ routes })` compiler with flat monomorphic closures
 * optimized for Bun 1.5 JIT and `bun compile` AOT.
 */

import { currentIpServer, trackServer } from "../http/client-ip.ts"
import { initSecureJson200, initSecureText200, isPlainJsonValue } from "../http/response.ts"
import { isHttpsUrl, parseQueryFromRawUrl } from "../http/url.ts"
import {
  applyDefaultHeadersDirect,
  applyHeaderOverrides,
  stripServerHeader,
} from "../security/defaults.ts"
import type { AppContext, BunRouteHandler, BunRoutes, HandlerReturn, HttpMethod } from "../types.ts"
import { RequestContext } from "./context.ts"
import {
  type PreparedRoute,
  type RuntimeConfig,
  dispatchLifecycle,
  finishOutput,
  handleErrorSync,
  rejectOverrideIfNeeded,
} from "./dispatch.ts"
import {
  HANDLER_BODY,
  HANDLER_PARAMS,
  HANDLER_QUERY,
  HANDLER_ZERO_ARG,
  type HandlerShapeMask,
  type PureHandlerInput,
  classifyHandler,
} from "./handler-shape.ts"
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

function checkBunRequestUrl(req: Request, rt: RuntimeConfig): boolean | Response {
  if (!rt.checkUrl) return false
  const rawUrl = req.url
  const https = rt.emitHsts && isHttpsUrl(rawUrl)
  if (rt.rejectMethodOverride) {
    const rej = rejectOverrideIfNeeded(req, rawUrl, rawUrl.indexOf("?"), https, rt)
    if (rej !== null) return rej
  }
  return https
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

  if (warmStaticCtx !== null && !rt.checkUrl && cr.headers === null) {
    const textInit = useHeaders ? initSecureText200(false) : undefined
    const jsonInit = useHeaders ? initSecureJson200(false) : undefined
    const shape = classifyHandler(fn)
    if (isDirectPureEligible(rt, cr, shape)) {
      const needParams = isParam && (shape & HANDLER_PARAMS) !== 0
      const needQuery = (shape & HANDLER_QUERY) !== 0
      const call0 = fn as () => HandlerReturn | Promise<HandlerReturn>
      const callPure = fn as (input: PureHandlerInput) => HandlerReturn | Promise<HandlerReturn>
      const fastAsync = cr.timeoutMs === 0 && rt.formatError === undefined
      const finishSync = (v: HandlerReturn): Response | Promise<Response> => {
        if (typeof v === "string") return useHeaders ? new Response(v, textInit) : new Response(v)
        if (v !== null && typeof v === "object") {
          if (isPlainJsonValue(v)) return useHeaders ? Response.json(v, jsonInit) : Response.json(v)
          if (v instanceof Response && !useHeaders) return stripServerHeader(v)
        }
        return finishOutput(v, false, rt, cr)
      }
      const onAsyncErr = (e: unknown): Response => handleErrorSync(e, false, rt, false)
      return (req) => {
        try {
          let out: HandlerReturn | Promise<HandlerReturn>
          if (shape === HANDLER_ZERO_ARG) {
            out = call0()
          } else {
            const params = needParams ? ((req as BunReq).params ?? EMPTY_PARAMS) : EMPTY_PARAMS
            out = callPure(
              needQuery ? { params, query: parseQueryFromRawUrl(req.url), req } : { params, req },
            )
          }
          if (fastAsync) {
            return out instanceof Promise ? out.then(finishSync, onAsyncErr) : finishSync(out)
          }
          return finishOutput(out, false, rt, cr, req)
        } catch (e) {
          return handleErrorSync(e, false, rt, false, req)
        }
      }
    }
    return (req, server) => {
      if (server !== currentIpServer && server !== undefined) trackServer(server)
      let ictx: RequestContext | undefined
      try {
        ictx = new RequestContext(
          req,
          isParam ? ((req as BunReq).params ?? EMPTY_PARAMS) : EMPTY_PARAMS,
          warmStaticCtx,
        )
        const out = fn(ictx)
        if (!ictx.hasPendingWork) {
          if (typeof out === "string") {
            ictx.flushDeferred()
            return useHeaders ? new Response(out, textInit) : new Response(out)
          }
          if (out !== null && typeof out === "object") {
            if (isPlainJsonValue(out)) {
              ictx.flushDeferred()
              return useHeaders ? Response.json(out, jsonInit) : Response.json(out)
            }
            if (out instanceof Response && !useHeaders) {
              ictx.flushDeferred()
              return stripServerHeader(out)
            }
          }
        }
        return finishOutput(out, false, rt, cr, req, ictx)
      } catch (e) {
        return handleErrorSync(e, false, rt, false, req, ictx)
      }
    }
  }

  let cachedStaticCtx = warmStaticCtx
  return (req, server) => {
    if (server !== currentIpServer && server !== undefined) trackServer(server)
    const urlCheck = checkBunRequestUrl(req, rt)
    if (urlCheck instanceof Response) return urlCheck
    const https = urlCheck
    const params = isParam ? ((req as BunReq).params ?? EMPTY_PARAMS) : EMPTY_PARAMS
    let staticCtx = cachedStaticCtx
    if (staticCtx === null) {
      const booted = getBooted()
      if (booted === null) {
        return bootForRequest(req, https, (b) => dispatch(cr, params, req, https, b, true))
      }
      if (booted.wrapScope !== undefined) return dispatch(cr, params, req, https, booted, true)
      cachedStaticCtx = staticCtx = booted.staticCtx
    }
    let ictx: RequestContext | undefined
    try {
      ictx = new RequestContext(req, params, staticCtx)
      return finishOutput(fn(ictx), https, rt, cr, req, ictx)
    } catch (e) {
      return handleErrorSync(e, https, rt, false, req, ictx)
    }
  }
}

/** Whether an app's hooks allow direct/JSON-POST fast paths (no lifecycle/derive/custom error formatter). */
export function isFastPathEligible(rt: RuntimeConfig): boolean {
  return rt.formatError === undefined && !rt.hooks.hasLifecycle && rt.hooks.derive.length === 0
}

/** Whether an app's hooks allow prebaked static `Response` entries on `Bun.serve({ routes })`. */
export function isNativeStaticEligible(rt: RuntimeConfig): boolean {
  return (
    rt.hooks.preRoute.length === 0 &&
    !rt.hooks.hasLifecycle &&
    rt.hooks.derive.length === 0 &&
    rt.hooks.onResponse.length === 0 &&
    !rt.checkUrl
  )
}

/** Whether a route qualifies for the specialized JSON-POST fast path (body-only, non-raw). */
export function isJsonPostRoute(cr: PreparedRoute): boolean {
  return cr.body !== null && !cr.rawBody && !cr.route.params && !cr.route.query && !cr.route.headers
}

/** Whether a direct route handler can execute on the zero-`RequestContext` pure fast path. */
export function isDirectPureEligible(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  shape: HandlerShapeMask,
): boolean {
  return !rt.checkUrl && cr.headers === null && shape >= 0 && (shape & HANDLER_BODY) === 0
}

/** Whether a JSON-POST route handler can execute on the zero-`RequestContext` pure fast path. */
export function isJsonPostPureEligible(
  rt: RuntimeConfig,
  cr: PreparedRoute,
  shape: HandlerShapeMask,
): boolean {
  return (
    !rt.checkUrl &&
    cr.timeoutMs === 0 &&
    cr.headers === null &&
    (shape === HANDLER_BODY || shape === (HANDLER_PARAMS | HANDLER_BODY))
  )
}

/** Compile Bun.serve-eligible routes directly into native route handlers. */
export function buildBunRoutes(
  preparedRoutes: readonly PreparedRoute[],
  rt: RuntimeConfig,
  getBooted: () => BootedState | null,
  bootForRequest: BootForRequestFn,
  dispatch: DispatchFn,
): BunRoutes {
  const map: BunRoutes = {}
  // preRoute plugins must inspect every request before routing; let Bun.serve delegate to fetch().
  if (rt.hooks.preRoute.length > 0) return map

  const groups = new Map<string, PreparedRoute[]>()
  for (const cr of preparedRoutes) {
    const bucket = groups.get(cr.path)
    if (bucket !== undefined) bucket.push(cr)
    else groups.set(cr.path, [cr])
  }

  const warm = getBooted()
  const warmNoScope = warm !== null && warm.wrapScope === undefined ? warm : null
  const fastEligible = isFastPathEligible(rt)

  const compileVerb = (cr: PreparedRoute, isParam: boolean): BunRouteHandler => {
    if (fastEligible && !cr.hasInput) {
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
    if (fastEligible && isJsonPostRoute(cr)) {
      return cr.body!.compileJsonPost(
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
    if (warmNoScope !== null && !rt.checkUrl && (!fastEligible || cr.hasInput)) {
      return (req, server) => {
        if (server !== currentIpServer && server !== undefined) trackServer(server)
        const params = isParam ? ((req as BunReq).params ?? EMPTY_PARAMS) : EMPTY_PARAMS
        return dispatchLifecycle(rt, cr, params, req, false, warmNoScope, true)
      }
    }

    return (req, server) => {
      if (server !== currentIpServer && server !== undefined) trackServer(server)
      const urlCheck = checkBunRequestUrl(req, rt)
      if (urlCheck instanceof Response) return urlCheck
      const https = urlCheck
      const params = isParam ? ((req as BunReq).params ?? EMPTY_PARAMS) : EMPTY_PARAMS
      const booted = getBooted()
      return booted === null
        ? bootForRequest(req, https, (b) => dispatch(cr, params, req, https, b, true))
        : dispatch(cr, params, req, https, booted, true)
    }
  }

  const nativeStatic = warm !== null && isNativeStaticEligible(rt)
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
  return applyDefaultHeadersDirect(res.clone(), false, false, overrides ?? undefined)
}
