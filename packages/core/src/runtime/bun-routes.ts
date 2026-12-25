/**
 * Native `Bun.serve({ routes })` compiler with flat monomorphic closures
 * optimized for Bun 1.5 JIT and `bun compile` AOT.
 */

import { currentIpServer, trackServer } from "../http/client-ip.ts"
import { isPlainJsonObject } from "../http/response.ts"
import { isHttpsUrl } from "../http/url.ts"
import { applyDefaultHeaders } from "../security/defaults.ts"
import type { AppContext, BunRouteHandler, BunRoutes, HttpMethod } from "../types.ts"
import { RequestContext } from "./context.ts"
import {
  type PreparedRoute,
  type RuntimeConfig,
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
) => Response | Promise<Response>

function compileMinimalHandler(
  cr: PreparedRoute,
  rt: RuntimeConfig,
  staticCtx: AppContext,
  isParam: boolean,
): BunRouteHandler {
  const fn = cr.handler
  return (req, server) => {
    if (server !== currentIpServer && server !== undefined) trackServer(server)
    try {
      const ictx = new RequestContext(
        req,
        isParam ? ((req as BunReq).params ?? EMPTY_PARAMS) : EMPTY_PARAMS,
        staticCtx,
      )
      const out = fn(ictx)
      if (!ictx.hasResponseSideEffects) {
        if (typeof out === "string") return new Response(out)
        if (out !== null && typeof out === "object" && isPlainJsonObject(out)) {
          return Response.json(out)
        }
      }
      return finishOutput(out, false, rt, cr, req, ictx)
    } catch (e) {
      return handleErrorSync(e, false, rt)
    }
  }
}

type BootForRequestFn = (
  req: Request,
  https: boolean,
  onReady: (booted: BootedState) => Response | Promise<Response>,
) => Response | Promise<Response>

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
  const fast =
    rt.formatError === undefined &&
    warm !== null &&
    !rt.hooks.hasLifecycle &&
    rt.hooks.derive.length === 0
  const minimal = fast && !rt.checkUrl && !rt.useHeaders

  const compileVerb = (cr: PreparedRoute, isParam: boolean): BunRouteHandler => {
    if (minimal && !cr.hasInput) return compileMinimalHandler(cr, rt, warm.staticCtx, isParam)
    if (
      fast &&
      cr.body !== null &&
      !cr.rawBody &&
      !cr.route.params &&
      !cr.route.query &&
      !cr.route.headers
    ) {
      return cr.body.compileJsonPost(
        cr,
        rt,
        warm.staticCtx,
        cr.route.body ? cr.route.body["~standard"] : null,
        isParam,
        warm,
        dispatch,
      )
    }

    const directSync = fast && !cr.hasInput
    const fn = cr.handler
    const staticCtx = warm?.staticCtx
    return (req, server) => {
      if (server !== currentIpServer && server !== undefined) trackServer(server)
      let https = false
      if (rt.checkUrl) {
        const rawUrl = req.url
        https = rt.hstsEnv !== false && isHttpsUrl(rawUrl)
        if (rt.rejectMethodOverride) {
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
        ? bootForRequest(req, https, (b) => dispatch(cr, params, req, https, b))
        : dispatch(cr, params, req, https, booted)
    }
  }

  const nativeStatic = warm !== null && !rt.hooks.hasLifecycle && rt.hooks.onResponse.length === 0
  const shadowed = shadowedPaths([...groups.keys()])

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
  const hasServer = res.headers.has("server")
  if (!useHeaders && overrides === null && !hasServer) return res
  const copy = res.clone()
  if (useHeaders) {
    return applyDefaultHeaders(copy, {
      https: false,
      emitHsts: false,
      ...(overrides !== null && { overrides }),
    })
  }
  const write = (headers: Headers): void => {
    headers.delete("server")
    if (overrides !== null) {
      for (const k in overrides) {
        if (!Object.hasOwn(overrides, k)) continue
        const key = k.toLowerCase()
        if (key === "server") continue
        const v = overrides[k]
        if (v !== undefined) headers.set(key, v)
      }
    }
  }
  try {
    write(copy.headers)
    return copy
  } catch {
    const headers = new Headers(copy.headers)
    write(headers)
    return new Response(copy.body, { status: copy.status, statusText: copy.statusText, headers })
  }
}
