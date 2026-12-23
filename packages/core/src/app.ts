/**
 * app() — builds a HyperApp from routes, groups, plugins, env, decorate.
 *
 * Performance architecture (Bun 1.5 JIT + AOT):
 * - Concrete monomorphic classes (`RequestContext`, `CompiledRoute`,
 *   `HookPlugins`, `BootedState`) with every field initialized in constructors
 *   so `bun compile` AOT compiles reads to fixed-offset struct loads and can
 *   stack-allocate non-escaping contexts.
 * - Zero-Promise synchronous fast path when boot is warm and the handler
 *   returns synchronously (returns `Response` directly to `Bun.serve`).
 * - Every Bun-compatible route (static + pure `:param`) is mounted directly
 *   onto `Bun.serve({ routes })`, consuming Bun's native Rust HTTP router and
 *   `req.params` with zero JS URL parsing or trie walk.
 * - Shared coarse timeout wheel for >=1s timeouts (zero per-request
 *   `setTimeout`/`clearTimeout` syscalls) and zero timers for sync handlers.
 * - Single-slot prebaked Response pointer check in `finalizeFast()` (zero
 *   native `Headers.has()` FFI calls on Hyper helper / coerced responses).
 */

import { buildBunRoutes } from "./bun-routes.ts"
import { setClientIp, trackServer } from "./client-ip.ts"
import { RequestContext } from "./context.ts"
import { type ContextBlueprint, resolveStaticContext } from "./decorate.ts"
import {
  BootedState,
  CompiledRoute,
  HookPlugins,
  applyOnResponse,
  checkMethodOverride,
  dispatchFullAsync,
  finalizeFast,
  finalizeSlow,
  handleErrorSync,
  hasBody,
  methodNotAllowedResponse,
  methodOverrideRejected,
  notFoundRouteResponse,
} from "./dispatch.ts"
import { markSecrets, parseEnv, withEnv } from "./env.ts"
import { HyperError } from "./error.ts"
import {
  type ClientManifest,
  type MCPManifest,
  type ManifestConfig,
  type OpenAPIManifest,
  type OpenAPIManifestConfig,
  toClientManifest,
  toMCPManifest,
  toOpenAPI,
} from "./projection.ts"
import { coerce } from "./response.ts"
import { EMPTY_PARAMS, Router } from "./router.ts"
import { DEFAULT_SECURITY } from "./security.ts"
import { isJsonType } from "./request.ts"
import { type StandardSchemaV1, isThenable } from "./standard-schema.ts"
import { settle } from "./timeout.ts"
import type {
  AppConfig,
  AppContext,
  HandlerReturn,
  HttpMethod,
  HyperApp,
  HyperPlugin,
  InvokeInput,
  InvokeResult,
  PlainRouterConfig,
  Route,
  RouteGroup,
  SecurityDefaults,
  TestOverrides,
} from "./types.ts"
import { extractPathname, isHttpsUrl } from "./url.ts"
import { WS_ROUTE_META_KEY, bindUpgradeServer, createBunWebSocketHandler } from "./ws.ts"

export function app(config: AppConfig = {}): HyperApp {
  const security: SecurityDefaults = {
    headers: config.security?.headers ?? DEFAULT_SECURITY.headers,
    bodyLimitBytes: config.security?.bodyLimitBytes ?? DEFAULT_SECURITY.bodyLimitBytes,
    rejectProtoKeys: config.security?.rejectProtoKeys ?? DEFAULT_SECURITY.rejectProtoKeys,
    maxJsonDepth: config.security?.maxJsonDepth ?? DEFAULT_SECURITY.maxJsonDepth,
    serverHeader: false,
    rejectMethodOverride:
      config.security?.rejectMethodOverride ?? DEFAULT_SECURITY.rejectMethodOverride,
    requestTimeoutMs: config.security?.requestTimeoutMs ?? DEFAULT_SECURITY.requestTimeoutMs,
    hstsEnv: config.security?.hstsEnv ?? DEFAULT_SECURITY.hstsEnv,
  }

  // Collect and compile routes.
  const allRoutes: Route[] = []
  if (config.routes) {
    for (let i = 0; i < config.routes.length; i++) allRoutes.push(config.routes[i]!)
  }
  if (config.groups) {
    for (let i = 0; i < config.groups.length; i++) {
      const g = config.groups[i]!
      const built: RouteGroup =
        typeof (g as { _buildGroup?: unknown })._buildGroup === "function"
          ? (g as unknown as { _buildGroup: () => RouteGroup })._buildGroup()
          : (g as RouteGroup)
      for (let j = 0; j < built.routes.length; j++) allRoutes.push(built.routes[j]!)
    }
  }
  if (config.router) {
    collectPlainRouter(config.router, allRoutes)
  }

  const plugins: readonly HyperPlugin[] = config.plugins ?? []
  const routeTransforms: Array<(route: Route) => Route> = []
  let hasBootPlugins = false
  for (let i = 0; i < plugins.length; i++) {
    const p = plugins[i]!
    if (p.transformRoute !== undefined) routeTransforms.push(p.transformRoute)
    if (p.context !== undefined || p.build !== undefined) hasBootPlugins = true
  }
  if (routeTransforms.length > 0) {
    for (let i = 0; i < allRoutes.length; i++) {
      let r = allRoutes[i]!
      for (let j = 0; j < routeTransforms.length; j++) {
        r = routeTransforms[j]!(r)
      }
      allRoutes[i] = r
    }
  }

  const compiledRoutes: CompiledRoute[] = new Array(allRoutes.length)
  for (let i = 0; i < allRoutes.length; i++) {
    compiledRoutes[i] = new CompiledRoute(allRoutes[i]!, security)
  }

  // Build JS fallback router lazily on first fetch() so Bun-native servers pay
  // zero trie/map memory and zero route-splitting cost at startup.
  let routerCache: Router<CompiledRoute> | null = null
  const getRouter = (): Router<CompiledRoute> => {
    if (routerCache === null) {
      const r = new Router<CompiledRoute>()
      for (let i = 0; i < compiledRoutes.length; i++) r.add(compiledRoutes[i]!)
      routerCache = r
    }
    return routerCache
  }

  // Eager sync boot when no env, decorators, or boot plugins are present.
  const hooks = new HookPlugins(plugins)
  const decorators = config.decorate ?? []
  const derives = config.derive ?? []
  const hasDerives = derives.length > 0
  const envRequired = config.env?.schema !== undefined
  const hasEnvSecrets = (config.env?.secrets?.length ?? 0) > 0
  const blueprint: ContextBlueprint = { decorators, derives }

  let bootedPromise: Promise<BootedState> | null = null
  let bootedCache: BootedState | null =
    !envRequired && !hasEnvSecrets && decorators.length === 0 && !hasBootPlugins
      ? new BootedState({}, {}, noopAsync, blueprint)
      : null

  const boot = async (): Promise<BootedState> => {
    const envLayers: StandardSchemaV1[] = []
    if (config.env?.schema) envLayers.push(config.env.schema as StandardSchemaV1)
    const env = await parseEnv(envLayers, config.env?.source)
    if (config.env?.secrets?.length) markSecrets(env, config.env.secrets)

    const { ctx: staticCtx, dispose } = await resolveStaticContext(blueprint, env)

    let builtPlugins = 0
    try {
      for (let i = 0; i < plugins.length; i++) {
        const p = plugins[i]!
        if (p.context) {
          const added = await p.context(env)
          if (added && typeof added === "object") {
            for (const [k, v] of Object.entries(added as Record<string, unknown>)) {
              staticCtx[k] = v
            }
          }
        }
        const onBuild = p.build
        if (onBuild) await onBuild(instance)
        builtPlugins = i + 1
      }
    } catch (e) {
      for (let j = builtPlugins - 1; j >= 0; j--) {
        const d = plugins[j]?.dispose
        if (d) {
          try {
            await d()
          } catch (err) {
            console.error("hyper: plugin dispose failed:", err)
          }
        }
      }
      await dispose()
      throw e
    }

    return new BootedState(env, staticCtx, dispose, blueprint)
  }

  const ensureBootedAsync = async (): Promise<BootedState> => {
    if (bootedCache !== null) return bootedCache
    if (bootedPromise === null) {
      bootedPromise = boot().then(
        (s) => {
          bootedCache = s
          return s
        },
        (e) => {
          // Something may not be up yet, such as the database, so the next request tries again.
          bootedPromise = null
          throw e
        },
      )
    }
    return bootedPromise
  }

  const rejectMethodOverride = security.rejectMethodOverride
  const useHeaders = security.headers
  const hstsEnv = security.hstsEnv
  const rejectProtoKeys = security.rejectProtoKeys
  const maxJsonDepth = security.maxJsonDepth
  const formatError = config.formatError
  const hasWs = allRoutes.some(
    (r) => (r.meta as Record<string, unknown>)[WS_ROUTE_META_KEY] === true,
  )
  const websocket = hasWs
    ? createBunWebSocketHandler(config.websocket, security.bodyLimitBytes)
    : undefined
  const hasLifecycleHooks = hooks.hasBefore || hooks.hasAfter || hooks.hasOnError

  const dispatchMatched = (
    cr: CompiledRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
  ): Response | Promise<Response> => {
    if (!hasLifecycleHooks && !hasDerives && !cr.hasAnyInput) {
      try {
        const out = cr.handler(
          new RequestContext(req, params, booted.staticCtx as unknown as AppContext),
        )
        if (isThenable<HandlerReturn>(out)) {
          return settle(
            out,
            cr.timeoutMs,
            (val) =>
              finalizeFast(
                coerce(val, useHeaders),
                https,
                useHeaders,
                hstsEnv,
                cr.routeOverrides,
                cr.hasMiddleware,
              ),
            (e) => handleErrorSync(e, https, useHeaders, hstsEnv, false, formatError, req),
          )
        }
        return finalizeFast(
          coerce(out, useHeaders),
          https,
          useHeaders,
          hstsEnv,
          cr.routeOverrides,
          cr.hasMiddleware,
        )
      } catch (e) {
        return handleErrorSync(e, https, useHeaders, hstsEnv, false, formatError, req)
      }
    }

    return dispatchFullAsync(
      cr,
      params,
      req,
      https,
      booted,
      hooks,
      hasDerives,
      useHeaders,
      hstsEnv,
      rejectProtoKeys,
      maxJsonDepth,
      formatError,
    )
  }

  const dispatchWithEnv = (
    cr: CompiledRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
  ): Response | Promise<Response> => {
    if (!envRequired) return dispatchMatched(cr, params, req, https, booted)
    return withEnv(booted.env, () => dispatchMatched(cr, params, req, https, booted))
  }

  const handleFetch = (req: Request, server?: unknown): Response | Promise<Response> => {
    if (server !== undefined) {
      trackServer(server)
      if (hasWs) bindUpgradeServer(req, server)
    }
    const rawUrl = req.url
    const https = isHttpsUrl(rawUrl)

    if (bootedCache === null) {
      return ensureBootedAsync().then(
        (b) => fetchWarm(req, rawUrl, https, b),
        (e) => handleErrorSync(e, https, useHeaders, hstsEnv, false, formatError, req),
      )
    }
    return fetchWarm(req, rawUrl, https, bootedCache)
  }
  const fetch = hooks.hasOnResponse
    ? (req: Request, server?: unknown) => applyOnResponse(hooks, req, handleFetch(req, server))
    : handleFetch

  const fetchWarm = (
    req: Request,
    rawUrl: string,
    https: boolean,
    booted: BootedState,
  ): Response | Promise<Response> => {
    const qIdx = rawUrl.indexOf("?")
    if (rejectMethodOverride) {
      const bad = checkMethodOverride(req, rawUrl, qIdx)
      if (bad !== null) {
        return finalizeSlow(
          methodOverrideRejected(bad, formatError, req),
          https,
          useHeaders,
          hstsEnv,
          null,
        )
      }
    }

    if (hooks.hasPreRoute) {
      return runPreRouteThenFetch(req, rawUrl, qIdx, https, booted)
    }

    return matchAndDispatch(req, rawUrl, qIdx, https, booted)
  }

  const runPreRouteThenFetch = async (
    req: Request,
    rawUrl: string,
    qIdx: number,
    https: boolean,
    booted: BootedState,
  ): Promise<Response> => {
    try {
      for (let i = 0; i < hooks.preRoute.length; i++) {
        const r = await hooks.preRoute[i]!({ req })
        if (r instanceof Response) {
          return finalizeSlow(r, https, useHeaders, hstsEnv, null)
        }
      }
    } catch (e) {
      return handleErrorSync(e, https, useHeaders, hstsEnv, false, formatError, req)
    }
    return matchAndDispatch(req, rawUrl, qIdx, https, booted)
  }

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

    const staticHit = router.findStatic(method, pathname)
    if (staticHit !== null) {
      return dispatchWithEnv(staticHit, EMPTY_PARAMS, req, https, booted)
    }

    const match = router.find(method as HttpMethod, pathname)
    if (match === null) {
      return hooks.hasOnNotFound
        ? runNotFound(req, method, pathname, https)
        : noRoute(req, method, pathname, https)
    }
    return dispatchWithEnv(match.route, match.params, req, https, booted)
  }

  const noRoute = (req: Request, method: string, pathname: string, https: boolean): Response => {
    const allow = getRouter().allow(pathname)
    const res =
      allow === null
        ? notFoundRouteResponse(method, pathname, formatError, req)
        : methodNotAllowedResponse(method, pathname, allow, formatError, req)
    return finalizeSlow(res, https, useHeaders, hstsEnv, null)
  }

  const runNotFound = async (
    req: Request,
    method: string,
    pathname: string,
    https: boolean,
  ): Promise<Response> => {
    try {
      for (let i = 0; i < hooks.onNotFound.length; i++) {
        const r = await hooks.onNotFound[i]!({ req })
        if (r instanceof Response) return finalizeSlow(r, https, useHeaders, hstsEnv, null)
      }
    } catch (e) {
      return handleErrorSync(e, https, useHeaders, hstsEnv, false, formatError, req)
    }
    return noRoute(req, method, pathname, https)
  }

  const routes = buildBunRoutes(
    compiledRoutes,
    (req, https, booted) => {
      const rawUrl = req.url
      return matchAndDispatch(req, rawUrl, rawUrl.indexOf("?"), https, booted)
    },
    () => bootedCache,
    ensureBootedAsync,
    dispatchWithEnv,
    hooks,
    hasLifecycleHooks,
    hasDerives,
    envRequired,
    rejectMethodOverride,
    useHeaders,
    hstsEnv,
    rejectProtoKeys,
    maxJsonDepth,
    formatError,
  )

  const fetchWithCtx = async (req: Request, extra: AppContext): Promise<Response> => {
    const run = async (): Promise<Response> => {
      try {
        const b = await ensureBootedAsync()
        const ctx = { ...b.staticCtx, ...extra }
        const last = { decorators, derives: [...derives, () => extra] }
        return await fetchWarm(req, req.url, false, new BootedState(b.env, ctx, b.dispose, last))
      } catch (e) {
        return handleErrorSync(e, false, useHeaders, hstsEnv, false, formatError, req)
      }
    }
    return hooks.hasOnResponse ? applyOnResponse(hooks, req, run()) : run()
  }

  const invoke = async (input: InvokeInput): Promise<InvokeResult> => {
    const rawPath = input.path.startsWith("/") ? input.path : `/${input.path}`
    const resolvedPath = input.params
      ? rawPath.replace(/:([A-Za-z0-9_]+)/g, (_, k: string) => {
          const v = input.params?.[k]
          if (v === undefined) {
            throw new HyperError({
              status: 400,
              code: "missing_path_param",
              message: `invoke: missing path param :${k}`,
            })
          }
          if (v === "" || v === "." || v === "..") throw invalidPathParam(k)
          return encodeURIComponent(v)
        })
      : rawPath
    const url = new URL(`http://local${resolvedPath}`)
    if (input.query) {
      for (const [k, v] of Object.entries(input.query)) {
        for (const item of Array.isArray(v) ? v : [v]) {
          if (item === undefined) continue
          url.searchParams.append(k, item instanceof Date ? item.toISOString() : String(item))
        }
      }
    }
    const headers = new Headers(input.headers)
    const body = hasBody(input.method) ? encodeInvokeBody(input.body, headers) : undefined
    const req = new Request(url, {
      method: input.method,
      headers,
      ...(body !== undefined && { body }),
    })
    if (input.clientIp !== undefined) setClientIp(req, input.clientIp)
    const res = await (input.ctx === undefined ? fetch(req) : fetchWithCtx(req, input.ctx))
    const text = await res.text()
    const isJson = isJsonType(res.headers.get("content-type") ?? "")
    const data = isJson ? (text === "" ? null : JSON.parse(text)) : text
    return { status: res.status, data, headers: res.headers }
  }

  const toOpenAPIFn = (cfg: OpenAPIManifestConfig = {}): OpenAPIManifest =>
    toOpenAPI(allRoutes, cfg)
  const toMCPFn = (cfg: ManifestConfig = {}): MCPManifest => toMCPManifest(allRoutes, cfg)
  const toClientFn = (cfg: ManifestConfig = {}): ClientManifest => toClientManifest(allRoutes, cfg)

  let disposed = false
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    // A start still under way opens things too, so wait for it.
    const booted = bootedCache ?? (await bootedPromise?.catch(() => null))
    await booted?.dispose()
    for (let i = plugins.length - 1; i >= 0; i--) {
      const fn = plugins[i]?.dispose
      if (fn !== undefined) {
        try {
          await fn()
        } catch (err) {
          console.error(`hyper: plugin "${plugins[i]!.name}" dispose failed:`, err)
        }
      }
    }
  }

  const instance: HyperApp = {
    fetch,
    routes,
    ...(websocket !== undefined && { websocket }),
    routeList: Object.freeze([...allRoutes]),
    invoke,
    toOpenAPI: toOpenAPIFn,
    toMCPManifest: toMCPFn,
    toClientManifest: toClientFn,
    __config: config,
    test: (overrides = {}) => makeTestApp(config, overrides),
    dispose,
  }
  return instance
}

/** Strings are JSON too, unless the caller set a content type and so encoded the body already. */
function encodeInvokeBody(body: unknown, headers: Headers): BodyInit | undefined {
  if (body === undefined) return undefined
  if (body instanceof FormData) {
    headers.delete("content-type") // `Request` adds one with the right boundary.
    return body
  }
  if (body instanceof URLSearchParams || body instanceof Blob || body instanceof ReadableStream) {
    return body
  }
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream")
    return body as BodyInit
  }
  if (typeof body === "string" && headers.has("content-type")) return body
  if (!headers.has("content-type")) headers.set("content-type", "application/json")
  return JSON.stringify(body)
}

function collectPlainRouter(router: PlainRouterConfig, out: Route[]): void {
  for (const v of Object.values(router)) {
    if (
      typeof v === "object" &&
      v !== null &&
      typeof (v as { handler?: unknown }).handler === "function" &&
      typeof (v as { method?: unknown }).method === "string" &&
      typeof (v as { path?: unknown }).path === "string"
    ) {
      out.push(v as Route)
    } else if (typeof v === "object" && v !== null) {
      collectPlainRouter(v as PlainRouterConfig, out)
    }
  }
}

function makeTestApp(base: AppConfig, overrides: TestOverrides): HyperApp {
  const env: AppConfig["env"] | undefined = base.env
    ? {
        ...base.env,
        source: { ...(base.env.source ?? {}), ...(overrides.env ?? {}) },
      }
    : overrides.env !== undefined
      ? { source: { ...overrides.env } }
      : base.env

  const addDecorators = toArray(overrides.decorate)
  const decorate =
    addDecorators.length > 0 ? [...(base.decorate ?? []), ...addDecorators] : base.decorate

  const addDerives = toArray(overrides.derive)
  const derive = addDerives.length > 0 ? [...(base.derive ?? []), ...addDerives] : base.derive

  let plugins = base.plugins ?? []
  if (overrides.plugins) {
    const { skip = [], replace = {}, add = [] } = overrides.plugins
    plugins = plugins
      .filter((p) => !skip.includes(p.name))
      .map((p) => replace[p.name] ?? p)
      .concat(add)
  }

  return app({
    ...base,
    ...(env !== undefined && { env }),
    ...(decorate !== undefined && { decorate }),
    ...(derive !== undefined && { derive }),
    plugins,
  })
}

function toArray<T>(x: T | readonly T[] | undefined): readonly T[] {
  if (x === undefined) return []
  return Array.isArray(x) ? (x as readonly T[]) : [x as T]
}

/** URL parsing collapses dot segments, so `/users/:id/x` with `..` would reach another route. */
function invalidPathParam(name: string): HyperError {
  return new HyperError({
    status: 400,
    code: "invalid_path_param",
    message: `Path param "${name}" can't be empty, "." or "..".`,
  })
}

async function noopAsync(): Promise<void> {}
