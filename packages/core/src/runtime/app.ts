/**
 * `app()` — builds an immutable, secure-by-default `HyperApp` HTTP runtime
 * with both `fetch()` and native `Bun.serve({ routes })` compilation.
 */

import { trackServer } from "../http/client-ip.ts"
import { extractPathname, isHttpsUrl } from "../http/url.ts"
import { DEFAULT_SECURITY, type SecurityDefaults } from "../security/defaults.ts"
import type {
  AppConfig,
  HttpMethod,
  HyperApp,
  PlainRouterConfig,
  Route,
  WebSocketRuntime,
} from "../types.ts"
import { buildBunRoutes } from "./bun-routes.ts"
import { RequestContext, hasContextOverrides } from "./context.ts"
import {
  type PreparedRoute,
  type RuntimeConfig,
  createRuntimeConfig,
  dispatchFullAsync,
  finalize,
  finishOutput,
  handleErrorSync,
  noRouteResponse,
  prepareRoute,
  rejectOverrideIfNeeded,
} from "./dispatch.ts"
import {
  type BootedState,
  type HyperPlugin,
  WARM_EMPTY_BOOT,
  applyOnResponse,
  bootPlugins,
  compileHooks,
  disposePlugins,
  noopAsync,
} from "./plugins.ts"
import { EMPTY_PARAMS, Router, lastRouterMissSawOtherMethod } from "./router.ts"

/**
 * Build an immutable `HyperApp` from routes, groups, routers, and plugins.
 *
 * @example
 * ```ts
 * const api = app({ routes: [route.get("/health").handle(() => ({ ok: true }))] })
 * ```
 */
export function app(config: AppConfig = {}): HyperApp {
  const security: SecurityDefaults =
    config.security === undefined
      ? DEFAULT_SECURITY
      : { ...DEFAULT_SECURITY, ...config.security, serverHeader: false }

  const allRoutes: Route[] = config.routes ? [...config.routes] : []
  if (config.groups) {
    for (const g of config.groups) {
      allRoutes.push(...("toRouteGroup" in g ? g.toRouteGroup().routes : g.routes))
    }
  }
  if (config.router) collectPlainRouter(config.router, allRoutes)

  const plugins: readonly HyperPlugin[] = config.plugins ?? []
  let needsBoot = false
  let hasDispose = false
  for (const p of plugins) {
    if (p.transformRoute) {
      for (let j = 0; j < allRoutes.length; j++) allRoutes[j] = p.transformRoute(allRoutes[j]!)
    }
    if (p.loadEnv || p.context || p.build) needsBoot = true
    if (p.dispose || p.context) hasDispose = true
  }

  let wsRuntime: WebSocketRuntime | undefined
  const preparedRoutes = allRoutes.map((r) => {
    wsRuntime ??= r.capabilities?.ws
    return prepareRoute(r, security)
  })

  let routerCache: Router<PreparedRoute> | null = null
  const getRouter = (): Router<PreparedRoute> => {
    if (routerCache === null) {
      const r = new Router<PreparedRoute>()
      for (const pr of preparedRoutes) r.add(pr)
      routerCache = r
    }
    return routerCache
  }

  const hooks = compileHooks(plugins)
  const rt = createRuntimeConfig(security, hooks, config.formatError)
  const websocket = wsRuntime?.createHandler(config.websocket, security.bodyLimitBytes)

  let bootedPromise: Promise<BootedState> | null = null
  let bootedCache: BootedState | null = needsBoot ? null : WARM_EMPTY_BOOT

  const ensureBooted = (): Promise<BootedState> =>
    bootedCache !== null
      ? Promise.resolve(bootedCache)
      : (bootedPromise ??= bootPlugins(plugins, instance).then(
          (s) => ((bootedCache = s), s),
          (e) => {
            bootedPromise = null
            throw e
          },
        ))

  const hasFastDispatch = !hooks.hasLifecycle && hooks.derive.length === 0
  const hasPreRoute = hooks.preRoute.length > 0
  const hasOnNotFound = hooks.onNotFound.length > 0
  const fastPostEligible = hasFastDispatch && rt.formatError === undefined

  const dispatchCore = (
    cr: PreparedRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
  ): Response | Promise<Response> => {
    if (hasFastDispatch && !hasContextOverrides()) {
      if (!cr.hasInput) {
        try {
          return finishOutput(
            cr.handler(new RequestContext(req, params, booted.staticCtx)),
            https,
            rt,
            cr,
            req,
          )
        } catch (e) {
          return handleErrorSync(e, https, rt, false, req)
        }
      }
      if (
        fastPostEligible &&
        cr.body !== null &&
        !cr.rawBody &&
        !cr.route.params &&
        !cr.route.query &&
        !cr.route.headers
      ) {
        const fast = cr.body.fastJsonPost(cr, params, req, https, rt, booted.staticCtx)
        if (fast !== null) return fast
      }
    }
    return dispatchFullAsync(rt, cr, params, req, https, booted)
  }

  const dispatch = (
    cr: PreparedRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
  ): Response | Promise<Response> =>
    booted.wrapScope !== undefined
      ? booted.wrapScope(() => dispatchCore(cr, params, req, https, booted))
      : dispatchCore(cr, params, req, https, booted)

  const matchAndDispatch = (
    req: Request,
    rawUrl: string,
    qIdx: number,
    https: boolean,
    booted: BootedState,
  ): Response | Promise<Response> => {
    const pathname = extractPathname(rawUrl, qIdx)
    const method = req.method
    const router = getRouter()
    const staticHit = router.matchStatic(method, pathname)
    if (staticHit !== undefined && staticHit !== null) {
      return dispatch(staticHit, EMPTY_PARAMS, req, https, booted)
    }
    const match = router.findDynamic(method as HttpMethod, pathname)
    if (match !== null) return dispatch(match.route, match.params, req, https, booted)
    const allow =
      staticHit === null || lastRouterMissSawOtherMethod() ? router.allow(pathname) : null
    if (!hasOnNotFound) return noRouteResponse(method, pathname, allow, https, rt, req)
    return runShortCircuit(hooks.onNotFound, req, https, rt, () =>
      noRouteResponse(method, pathname, allow, https, rt, req),
    )
  }

  const routeRequest = (
    req: Request,
    rawUrl: string,
    https: boolean,
    booted: BootedState,
  ): Response | Promise<Response> => {
    const qIdx = rawUrl.indexOf("?")
    if (rt.rejectMethodOverride) {
      const rej = rejectOverrideIfNeeded(req, rawUrl, qIdx, https, rt)
      if (rej !== null) return rej
    }
    if (!hasPreRoute) return matchAndDispatch(req, rawUrl, qIdx, https, booted)
    return runShortCircuit(hooks.preRoute, req, https, rt, () =>
      matchAndDispatch(req, rawUrl, qIdx, https, booted),
    )
  }

  const handleFetch = (req: Request, server?: unknown): Response | Promise<Response> => {
    if (server !== undefined) {
      trackServer(server)
      wsRuntime?.bindServer(req, server)
    }
    const rawUrl = req.url
    const https = isHttpsUrl(rawUrl)
    return bootedCache === null
      ? ensureBooted().then(
          (b) => routeRequest(req, rawUrl, https, b),
          (e) => handleErrorSync(e, https, rt, false, req),
        )
      : routeRequest(req, rawUrl, https, bootedCache)
  }

  const fetch =
    hooks.onResponse.length > 0
      ? (req: Request, server?: unknown) => applyOnResponse(hooks, req, handleFetch(req, server))
      : handleFetch

  const routes = buildBunRoutes(preparedRoutes, rt, () => bootedCache, ensureBooted, dispatch)

  let disposed = false
  const dispose = hasDispose
    ? async (): Promise<void> => {
        if (disposed) return
        disposed = true
        const booted = (await bootedPromise?.catch(() => null)) ?? bootedCache
        await disposePlugins(plugins)
        await booted?.disposeContext?.()
      }
    : noopAsync

  const instance: HyperApp = {
    fetch,
    routes,
    ...(websocket !== undefined && { websocket }),
    routeList: Object.freeze(allRoutes),
    config,
    dispose,
    [Symbol.asyncDispose]: dispose,
  }
  return instance
}

async function runShortCircuit(
  hooks: readonly ((args: {
    readonly req: Request
  }) => Response | undefined | Promise<Response | undefined>)[],
  req: Request,
  https: boolean,
  rt: RuntimeConfig,
  next: () => Response | Promise<Response>,
): Promise<Response> {
  try {
    for (const h of hooks) {
      const r = await h({ req })
      if (r instanceof Response) return finalize(r, https, rt)
    }
  } catch (e) {
    return handleErrorSync(e, https, rt, false, req)
  }
  return next()
}

function collectPlainRouter(router: PlainRouterConfig, out: Route[]): void {
  for (const v of Object.values(router)) {
    if (!v || typeof v !== "object") continue
    const r = v as Partial<Route>
    if (
      typeof r.handler === "function" &&
      typeof r.method === "string" &&
      typeof r.path === "string"
    ) {
      out.push(v as Route)
    } else {
      collectPlainRouter(v as PlainRouterConfig, out)
    }
  }
}
