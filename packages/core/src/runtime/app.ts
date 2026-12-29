/**
 * `app()` — builds an immutable, secure-by-default `HyperApp` HTTP runtime
 * with both `fetch()` and native `Bun.serve({ routes })` compilation.
 */

import { buildBunRoutes } from "@hyper/core/platform"
import { currentIpServer, trackServer } from "../http/client-ip.ts"
import { extractPathname, isHttpsUrl } from "../http/url.ts"
import { isThenable } from "../schema/standard.ts"
import {
  DEFAULT_BODY_LIMIT_BYTES,
  DEFAULT_SECURITY,
  type SecurityDefaults,
} from "../security/defaults.ts"
import { HyperError } from "../security/error.ts"
import {
  type AppConfig,
  type AppLike,
  type BunRoutes,
  type HttpMethod,
  type HyperApp,
  type PageEntry,
  type PageRuntime,
  type PlainRouterConfig,
  type Route,
  type WebSocketRuntime,
  resolveApp,
} from "../types.ts"
import { RequestContext, hasContextOverrides } from "./context.ts"
import {
  type PreparedRoute,
  type RuntimeConfig,
  bootUnavailableResponse,
  createRuntimeConfig,
  dispatchLifecycle,
  finalize,
  finishOutput,
  handleErrorSync,
  noRouteResponse,
  prepareRoute,
  rejectOverrideIfNeeded,
} from "./dispatch.ts"
import { compileFastFetch } from "./fetch-compiler.ts"
import {
  type BootedState,
  type HyperPlugin,
  WARM_EMPTY_BOOT,
  applyOnResponse,
  bootPlugins,
  compileHooks,
  disposePlugins,
  isBootlessPlugin,
  noopAsync,
} from "./plugins.ts"
import { EMPTY_PARAMS, Router, lastRouterMissSawOtherMethod } from "./router.ts"

export type RetryStatus = "idle" | "attempting" | number

export interface StartupController {
  readonly isReady: () => boolean
  readonly boot: () => BootedState | Promise<BootedState>
  readonly setRetry: (status: RetryStatus) => void
  readonly onDispose: (cleanup: () => void) => void
}

let startupControllers: WeakMap<HyperApp, StartupController> | null = null
let disposeControllers: WeakMap<
  HyperApp,
  (drain: boolean, drainLimitMs?: number) => Promise<void>
> | null = null

export function getStartupController(target: HyperApp): StartupController | undefined {
  return startupControllers?.get(target)
}

/** Internal bounded disposal entry used by `Hyper.close(drain, drainLimitMs)` / `SIGTERM` drain. */
export function disposeApp(target: HyperApp, drain = true, drainLimitMs?: number): Promise<void> {
  const fn = disposeControllers?.get(target)
  return fn ? fn(drain, drainLimitMs) : target.dispose()
}

/** Largest body limit across the app's security default and every registered route. */
export function largestBodyLimit(api: AppLike): number {
  const resolved = resolveApp(api)
  let max = resolved.config.security?.bodyLimitBytes ?? DEFAULT_BODY_LIMIT_BYTES
  for (const r of resolved.routeList) max = Math.max(max, r.meta.bodyLimitBytes ?? 0)
  return max
}

const EMPTY_PAGES: readonly PageEntry[] = /* @__PURE__ */ Object.freeze([])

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
  const seenRoutes = new Set<string>()
  const preparedRoutes = allRoutes.map((r) => {
    const key = `${r.method} ${r.path}`
    if (seenRoutes.has(key)) throw new Error(`Duplicate route: ${key}`)
    seenRoutes.add(key)
    wsRuntime ??= r.capabilities?.ws
    return prepareRoute(r, security, config.validationErrorStatus)
  })

  const rawPages = config.pages
  const pageRuntime: PageRuntime | undefined = rawPages?.find((p) => p.runtime)?.runtime
  const allPages: readonly PageEntry[] =
    rawPages && rawPages.length > 0
      ? pageRuntime
        ? pageRuntime.validatePages(rawPages, allRoutes)
        : Object.freeze([...rawPages])
      : EMPTY_PAGES

  let routerCache: Router<PreparedRoute> | null = null
  const getRouter = (): Router<PreparedRoute> => {
    if (routerCache === null) {
      const r = new Router<PreparedRoute>()
      for (const pr of preparedRoutes) {
        r.add(pr)
        if (hasFastDispatch && !pr.hasInput && pr.fastFetch === undefined) {
          pr.fastFetch = compileFastFetch(pr, rt)
        }
      }
      routerCache = r
    }
    return routerCache
  }

  let pendingDeferred: Set<Promise<void>> | null = null
  const trackDeferred = (p: Promise<void>): void => {
    const set = (pendingDeferred ??= new Set())
    set.add(p)
    p.finally(() => {
      set.delete(p)
    })
  }

  const drainDeferred = async (limitMs?: number): Promise<void> => {
    if (
      pendingDeferred === null ||
      pendingDeferred.size === 0 ||
      (limitMs !== undefined && limitMs <= 0)
    ) {
      return
    }
    const wait = (async () => {
      while (pendingDeferred !== null && pendingDeferred.size > 0) {
        await Promise.allSettled([...pendingDeferred])
      }
    })()
    if (limitMs === undefined) {
      await wait
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        wait,
        new Promise<void>((r) => {
          timer = setTimeout(r, limitMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  const hooks = compileHooks(plugins)
  const rt = createRuntimeConfig(
    security,
    hooks,
    config.formatError,
    undefined,
    trackDeferred,
    config.validationErrorStatus,
    config.onValidationError,
  )
  const websocket = wsRuntime?.createHandler(config.websocket, security.bodyLimitBytes)

  let bootedPromise: Promise<BootedState> | null = null
  let bootedCache: BootedState | null = needsBoot ? null : WARM_EMPTY_BOOT
  let retryStatus: RetryStatus = "idle"
  let onDisposeHook: (() => void) | undefined
  let lastLogged: unknown

  const commitBoot = (state: BootedState): BootedState => {
    bootedCache = state
    retryStatus = "idle"
    bootedPromise = null
    return state
  }

  const startBoot = (req?: Request): BootedState | Promise<BootedState> => {
    if (bootedCache !== null) return bootedCache
    if (bootedPromise !== null) return bootedPromise
    if (disposePromise !== null) throw new Error("HyperApp has already been disposed.")
    const res = bootPlugins(plugins, instance, req)
    if (isThenable<BootedState>(res)) {
      return (bootedPromise = res.then(commitBoot, (err) => {
        bootedPromise = null
        throw err
      }))
    }
    return commitBoot(res)
  }

  const ready = (): Promise<void> => {
    try {
      const res = startBoot()
      return isThenable<BootedState>(res) ? res.then(noopAsync) : Promise.resolve()
    } catch (err) {
      return Promise.reject(err)
    }
  }

  const unavailable = (req: Request, https: boolean): Response =>
    bootUnavailableResponse(https, rt, req, typeof retryStatus === "number" ? retryStatus : 0)

  const bootForRequest = (
    req: Request,
    https: boolean,
    onReady: (booted: BootedState) => Response | Promise<Response>,
  ): Response | Promise<Response> => {
    if (bootedPromise === null && typeof retryStatus === "number" && retryStatus > Date.now()) {
      return unavailable(req, https)
    }
    const onFail = (err: unknown): Response => {
      if (retryStatus === "idle" && err !== lastLogged) {
        lastLogged = err
        console.error("hyper: startup failed", err)
      }
      if (err instanceof HyperError) return handleErrorSync(err, https, rt, true, req)
      return unavailable(req, https)
    }
    try {
      const res = startBoot(req)
      return isThenable<BootedState>(res) ? res.then(onReady, onFail) : onReady(res)
    } catch (err) {
      return onFail(err)
    }
  }

  const hasFastDispatch = !hooks.hasLifecycle && hooks.derive.length === 0
  const hasPreRoute = hooks.preRoute.length > 0
  const needsPreDispatch = rt.rejectMethodOverride || hasPreRoute
  const hasOnNotFound = hooks.onNotFound.length > 0
  const fastPostEligible =
    hasFastDispatch && rt.formatError === undefined && rt.onValidationError === undefined

  const dispatchCore = (
    cr: PreparedRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
    socketFramed = false,
  ): Response | Promise<Response> => {
    if (!hasContextOverrides()) {
      if (cr.fastFetch) return cr.fastFetch(req, params, https)
      if (hasFastDispatch) {
        if (!cr.hasInput) {
          let ictx: RequestContext | undefined
          try {
            ictx = new RequestContext(req, params, booted.staticCtx)
            return finishOutput(cr.handler(ictx), https, rt, cr, req, ictx)
          } catch (e) {
            return handleErrorSync(e, https, rt, false, req, ictx, cr.headers)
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
          const fast = cr.body.fastJsonPost(
            cr,
            params,
            req,
            https,
            rt,
            booted.staticCtx,
            socketFramed,
          )
          if (fast !== null) return fast
        }
      }
    }
    return dispatchLifecycle(rt, cr, params, req, https, booted, socketFramed)
  }

  const dispatch = (
    cr: PreparedRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
    socketFramed = false,
  ): Response | Promise<Response> =>
    booted.wrapScope !== undefined
      ? booted.wrapScope(() => dispatchCore(cr, params, req, https, booted, socketFramed))
      : dispatchCore(cr, params, req, https, booted, socketFramed)

  const matchAndDispatch = (
    req: Request,
    rawUrl: string,
    https: boolean,
    booted: BootedState,
    socketFramed: boolean,
  ): Response | Promise<Response> => {
    const pathname = extractPathname(rawUrl)
    const method = req.method
    const router = routerCache ?? getRouter()
    const staticHit = router.matchStatic(method, pathname)
    if (staticHit !== undefined) {
      return dispatch(staticHit, EMPTY_PARAMS, req, https, booted, socketFramed)
    }
    const match = router.findDynamic(method as HttpMethod, pathname)
    if (match !== null) {
      return dispatch(match.route, match.params, req, https, booted, socketFramed)
    }
    if (pageRuntime && (method === "GET" || method === "HEAD")) {
      const hit = pageRuntime.matchPage(allPages, pathname)
      if (hit !== null) {
        return finalize(pageRuntime.pageFetchResponse(hit, method === "HEAD"), https, rt)
      }
    }
    const allow =
      router.hasStatic(pathname) || lastRouterMissSawOtherMethod() ? router.allow(pathname) : null
    if (!hasOnNotFound) return noRouteResponse(method, pathname, allow, https, rt, req)
    return runShortCircuit(hooks.onNotFound, req, https, rt, () =>
      noRouteResponse(method, pathname, allow, https, rt, req),
    )
  }

  const routeRequest = (
    b: BootedState,
    req: Request,
    rawUrl: string,
    https: boolean,
    socketFramed: boolean,
  ): Response | Promise<Response> => {
    if (rt.rejectMethodOverride) {
      const rej = rejectOverrideIfNeeded(req, rawUrl, rawUrl.indexOf("?"), https, rt)
      if (rej !== null) return rej
    }
    return hasPreRoute
      ? runShortCircuit(hooks.preRoute, req, https, rt, () =>
          matchAndDispatch(req, rawUrl, https, b, socketFramed),
        )
      : matchAndDispatch(req, rawUrl, https, b, socketFramed)
  }

  const runWrapRequest = (
    wrap: NonNullable<BootedState["wrapRequest"]>,
    req: Request,
    https: boolean,
    fn: () => Response | Promise<Response>,
    routeHeaders?: Record<string, string> | null,
  ): Response | Promise<Response> => {
    try {
      const out = wrap(req, fn)
      return isThenable<Response>(out)
        ? out.then(undefined, (e) =>
            handleErrorSync(e, https, rt, false, req, undefined, routeHeaders),
          )
        : out
    } catch (e) {
      return handleErrorSync(e, https, rt, false, req, undefined, routeHeaders)
    }
  }

  const dispatchWithHooks = (
    b: BootedState,
    req: Request,
    rawUrl: string,
    https: boolean,
    socketFramed: boolean,
  ): Response | Promise<Response> =>
    b.wrapRequest === undefined
      ? routeRequest(b, req, rawUrl, https, socketFramed)
      : runWrapRequest(b.wrapRequest, req, https, () =>
          routeRequest(b, req, rawUrl, https, socketFramed),
        )

  const dispatchBun = (
    cr: PreparedRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
    socketFramed = false,
  ): Response | Promise<Response> =>
    booted.wrapRequest === undefined
      ? dispatch(cr, params, req, https, booted, socketFramed)
      : runWrapRequest(
          booted.wrapRequest,
          req,
          https,
          () => dispatch(cr, params, req, https, booted, socketFramed),
          cr.headers,
        )

  const handleFetch = (req: Request, server?: unknown): Response | Promise<Response> => {
    let socketFramed = false
    if (server !== undefined && server !== null) {
      wsRuntime?.bindServer(req, server)
      if (server === currentIpServer) {
        socketFramed = true
      } else {
        trackServer(server)
        socketFramed = typeof (server as { readonly requestIP?: unknown }).requestIP === "function"
      }
    }
    const rawUrl = req.url
    const https = rt.emitHsts && isHttpsUrl(rawUrl)
    const b = bootedCache
    if (b === null) {
      return bootForRequest(req, https, (booted) =>
        dispatchWithHooks(booted, req, rawUrl, https, socketFramed),
      )
    }
    return b.wrapRequest === undefined && !needsPreDispatch
      ? matchAndDispatch(req, rawUrl, https, b, socketFramed)
      : dispatchWithHooks(b, req, rawUrl, https, socketFramed)
  }

  const fetch =
    hooks.onResponse.length > 0
      ? (req: Request, server?: unknown) => applyOnResponse(hooks, req, handleFetch(req, server))
      : handleFetch

  let cachedRoutesBooted = false
  let cachedRoutes: BunRoutes | null = null
  const getRoutes = (): BunRoutes => {
    const isBooted = bootedCache !== null
    if (cachedRoutes === null || (isBooted && !cachedRoutesBooted)) {
      cachedRoutesBooted = isBooted
      const routes = buildBunRoutes(
        preparedRoutes,
        rt,
        () => bootedCache,
        bootForRequest,
        dispatchBun,
      )
      if (allPages.length > 0) {
        if (pageRuntime) {
          pageRuntime.mountPagesOnBunRoutes(
            routes,
            allPages,
            preparedRoutes.map((cr) => cr.path),
            fetch,
          )
        } else {
          for (const p of allPages) routes[p.path] = p.bundle
        }
      }
      cachedRoutes = routes
    }
    return cachedRoutes
  }

  let disposePromise: Promise<void> | null = null
  const disposeWithOptions = (drain = true, drainLimitMs?: number): Promise<void> => {
    if (disposePromise !== null) return disposePromise
    disposePromise = (async () => {
      onDisposeHook?.()
      retryStatus = "idle"
      if (drain) await drainDeferred(drainLimitMs)
      if (hasDispose || needsBoot) {
        const booted = (await bootedPromise?.catch(() => null)) ?? bootedCache
        if (booted !== null) {
          await disposePlugins(plugins)
          await booted.disposeContext?.()
        } else if (hasDispose) {
          await disposePlugins(plugins.filter(isBootlessPlugin))
        }
      }
    })()
    return disposePromise
  }
  const dispose = (): Promise<void> => disposeWithOptions(true)

  const instance: HyperApp = {
    fetch,
    get routes(): BunRoutes {
      return getRoutes()
    },
    ...(websocket !== undefined && { websocket }),
    routeList: Object.freeze(allRoutes),
    pageList: allPages,
    config,
    ready,
    dispose,
    [Symbol.asyncDispose]: dispose,
  }
  ;(disposeControllers ??= new WeakMap()).set(instance, disposeWithOptions)
  if (needsBoot) {
    ;(startupControllers ??= new WeakMap()).set(instance, {
      isReady: () => bootedCache !== null,
      boot: startBoot,
      setRetry: (status) => {
        retryStatus = status
      },
      onDispose: (cleanup) => {
        onDisposeHook = cleanup
      },
    })
  }
  return instance
}

function runShortCircuit(
  hooks: readonly ((args: {
    readonly req: Request
  }) => Response | undefined | Promise<Response | undefined>)[],
  req: Request,
  https: boolean,
  rt: RuntimeConfig,
  next: () => Response | Promise<Response>,
  startIdx = 0,
): Response | Promise<Response> {
  try {
    for (let i = startIdx; i < hooks.length; i++) {
      const r = hooks[i]!({ req })
      if (isThenable<Response | undefined>(r)) {
        return Promise.resolve(r).then(
          (val) => {
            try {
              return val instanceof Response
                ? finalize(val, https, rt)
                : runShortCircuit(hooks, req, https, rt, next, i + 1)
            } catch (e) {
              return handleErrorSync(e, https, rt, false, req)
            }
          },
          (e) => handleErrorSync(e, https, rt, false, req),
        )
      }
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
