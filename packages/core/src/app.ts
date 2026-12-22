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
 * - Zero-context-allocation fast path when a route has no schemas/middleware
 *   and `handler.length === 0`.
 * - Every Bun-compatible route (static + pure `:param`) is mounted directly
 *   onto `Bun.serve({ routes })`, consuming Bun's native Rust HTTP router and
 *   `req.params` with zero JS URL parsing or trie walk.
 * - Shared coarse timeout wheel for >=1s timeouts (zero per-request
 *   `setTimeout`/`clearTimeout` syscalls) and zero timers for sync handlers.
 * - Single-slot prebaked Response pointer check in `finalize()` (zero
 *   native `Headers.has()` FFI calls on Hyper helper / coerced responses).
 */

import { type ContextBlueprint, applyDeriveSync, resolveStaticContext } from "./decorate.ts"
import { parseEnv, withEnv } from "./env.ts"
import { HyperError, asHyperError } from "./error.ts"
import {
  type ClientManifest,
  type MCPManifest,
  type OpenAPIManifest,
  type OpenAPIManifestConfig,
  toClientManifest,
  toMCPManifest,
  toOpenAPI,
} from "./projection.ts"
import { parseBodyAuto } from "./request.ts"
import {
  INIT_JSON_200,
  INIT_NO_CONTENT_204,
  INIT_NO_CONTENT_204_MINIMAL,
  INIT_TEXT_200,
  coerce,
  consumePrebakedFlag,
  errorResponse,
} from "./response.ts"
import { EMPTY_PARAMS, MethodSlots, Router, hasPathParams, isBunNativePath } from "./router.ts"
import {
  DEFAULT_SECURITY,
  PrototypePollutionError,
  applyDefaultHeaders,
  assertNoProtoKeys,
  findMethodOverrideHeader,
} from "./security.ts"
import {
  SchemaValidationError,
  type StandardSchemaV1,
  type StandardSchemaV1Props,
  type StandardSchemaV1Result,
  isThenable,
  parseStandardSync,
} from "./standard-schema.ts"
import type {
  AppConfig,
  AppContext,
  BunRouteHandler,
  BunRoutes,
  HandlerReturn,
  HttpMethod,
  HyperApp,
  HyperPlugin,
  InternalHandlerCtx,
  InvokeInput,
  InvokeResult,
  Route,
  RouteHandler,
  SecurityDefaults,
} from "./types.ts"

// Monomorphic runtime classes (all fields initialized up front for AOT).

class BootedState {
  readonly env: Record<string, unknown>
  readonly staticCtx: Record<string, unknown>
  readonly dispose: () => Promise<void>
  readonly blueprint: ContextBlueprint
  constructor(
    env: Record<string, unknown>,
    staticCtx: Record<string, unknown>,
    dispose: () => Promise<void>,
    blueprint: ContextBlueprint,
  ) {
    this.env = env
    this.staticCtx = staticCtx
    this.dispose = dispose
    this.blueprint = blueprint
  }
}

type PreRouteHookFn = NonNullable<NonNullable<HyperPlugin["request"]>["preRoute"]>
type BeforeHookFn = NonNullable<NonNullable<HyperPlugin["request"]>["before"]>
type AfterHookFn = NonNullable<NonNullable<HyperPlugin["request"]>["after"]>
type OnErrorHookFn = NonNullable<NonNullable<HyperPlugin["request"]>["onError"]>

class HookPlugins {
  readonly preRoute: readonly PreRouteHookFn[]
  readonly before: readonly BeforeHookFn[]
  readonly after: readonly AfterHookFn[]
  readonly onError: readonly OnErrorHookFn[]
  readonly hasPreRoute: boolean
  readonly hasBefore: boolean
  readonly hasAfter: boolean
  readonly hasOnError: boolean
  constructor(plugins: readonly HyperPlugin[]) {
    const preRoute: PreRouteHookFn[] = []
    const before: BeforeHookFn[] = []
    const after: AfterHookFn[] = []
    const onError: OnErrorHookFn[] = []
    for (let i = 0; i < plugins.length; i++) {
      const r = plugins[i]!.request
      if (r === undefined) continue
      if (r.preRoute !== undefined) preRoute.push(r.preRoute)
      if (r.before !== undefined) before.push(r.before)
      if (r.after !== undefined) after.push(r.after)
      if (r.onError !== undefined) onError.push(r.onError)
    }
    this.preRoute = preRoute
    this.before = before
    this.after = after
    this.onError = onError
    this.hasPreRoute = preRoute.length > 0
    this.hasBefore = before.length > 0
    this.hasAfter = after.length > 0
    this.hasOnError = onError.length > 0
  }
}

class LazyRequestExtras {
  url: URL | null = null
  headers: unknown = undefined
  hasHeaders = false
  rh: Headers | null = null
  cookies: import("bun").CookieMap | null = null
}

const QUERY_UNSET: unknown = {}

/**
 * Compact 6-field monomorphic per-request handler context.
 * `query` is cached directly on the instance (no `LazyRequestExtras` allocation
 * for common query-reading handlers); rarely-accessed lazy fields (`url`,
 * `headers`, `responseHeaders`, `cookies`) live in a single nullable `_extra` slot.
 */
class RequestContext implements InternalHandlerCtx {
  readonly req: Request
  params: Record<string, string>
  body: unknown
  readonly ctx: AppContext
  _query: unknown = QUERY_UNSET
  _extra: LazyRequestExtras | null = null

  constructor(req: Request, params: Record<string, string>, ctx: AppContext, body?: unknown) {
    this.req = req
    this.params = params
    this.body = body
    this.ctx = ctx
  }

  _ensureExtra(): LazyRequestExtras {
    let e = this._extra
    if (e === null) {
      e = new LazyRequestExtras()
      this._extra = e
    }
    return e
  }

  get url(): URL {
    const e = this._ensureExtra()
    let u = e.url
    if (u === null) {
      u = new URL(this.req.url)
      e.url = u
    }
    return u
  }

  get query(): unknown {
    let q = this._query
    if (q === QUERY_UNSET) {
      q = parseQueryFromRawUrl(this.req.url)
      this._query = q
    }
    return q
  }

  get headers(): unknown {
    const e = this._ensureExtra()
    if (!e.hasHeaders) {
      const out: Record<string, string> = {}
      this.req.headers.forEach((v, k) => {
        out[k] = v
      })
      e.headers = out
      e.hasHeaders = true
    }
    return e.headers
  }

  get responseHeaders(): Headers {
    const e = this._ensureExtra()
    let rh = e.rh
    if (rh === null) {
      rh = new Headers()
      e.rh = rh
    }
    return rh
  }

  cookies(): import("bun").CookieMap {
    const e = this._ensureExtra()
    let c = e.cookies
    if (c === null) {
      c = new Bun.CookieMap(this.req.headers.get("cookie") ?? "")
      e.cookies = c
    }
    return c
  }
}

/**
 * Per-route precomputed dispatch metadata — computed once at `app()` time
 * so the hot path never re-inspects route metadata, security config, or schemas.
 */
class CompiledRoute {
  readonly method: HttpMethod
  readonly path: string
  readonly route: Route
  readonly handler: RouteHandler
  readonly isStatic: boolean
  readonly staticResponse: Response | null
  readonly paramsSchema: StandardSchemaV1 | null
  readonly querySchema: StandardSchemaV1 | null
  readonly bodySchema: StandardSchemaV1 | null
  readonly headersSchema: StandardSchemaV1 | null
  readonly hasBodyMethod: boolean
  readonly hasAnyInput: boolean
  readonly zeroArg: boolean
  readonly timeoutMs: number
  readonly routeOverrides: Record<string, string> | null
  readonly hasMiddleware: boolean

  constructor(route: Route, security: SecurityDefaults) {
    this.method = route.method
    this.path = route.path
    this.route = route
    this.handler = route.handler
    this.isStatic = route.kind === "static"
    this.staticResponse = route.staticResponse ?? null
    this.paramsSchema = route.params ?? null
    this.querySchema = route.query ?? null
    this.bodySchema = route.body ?? null
    this.headersSchema = route.headers ?? null
    this.hasBodyMethod = hasBody(route.method)
    this.hasAnyInput =
      this.paramsSchema !== null ||
      this.querySchema !== null ||
      this.bodySchema !== null ||
      this.headersSchema !== null ||
      this.hasBodyMethod
    this.hasMiddleware = (route.middlewareTags?.length ?? 0) > 0
    this.zeroArg = !this.hasAnyInput && !this.hasMiddleware && route.handler.length === 0
    const metaTimeout = route.meta.timeoutMs
    this.timeoutMs = typeof metaTimeout === "number" ? metaTimeout : security.requestTimeoutMs
    this.routeOverrides = route.meta.headers ?? null
  }
}

// Shared coarse timeout wheel (avoids per-request setTimeout for >= 1000ms).

class TimeoutEntry {
  readonly deadline: number
  readonly ms: number
  readonly reject: (err: HyperError) => void
  constructor(deadline: number, ms: number, reject: (err: HyperError) => void) {
    this.deadline = deadline
    this.ms = ms
    this.reject = reject
  }
}

const coarseTimeouts = new Set<TimeoutEntry>()
let coarseTimer: ReturnType<typeof setInterval> | null = null

function startCoarseWheel(): void {
  if (coarseTimer !== null) return
  coarseTimer = setInterval(() => {
    const now = Date.now()
    for (const entry of coarseTimeouts) {
      if (now >= entry.deadline) {
        coarseTimeouts.delete(entry)
        entry.reject(timeoutError(entry.ms))
      }
    }
    if (coarseTimeouts.size === 0 && coarseTimer !== null) {
      clearInterval(coarseTimer)
      coarseTimer = null
    }
  }, 500)
  if (typeof (coarseTimer as { unref?: () => void }).unref === "function") {
    ;(coarseTimer as { unref: () => void }).unref()
  }
}

function timeoutError(ms: number): HyperError {
  return new HyperError({
    status: 504,
    code: "request_timeout",
    message: `Handler exceeded ${ms}ms timeout.`,
    why: "The handler did not produce a response in time.",
    fix: "Make the handler faster, raise `security.requestTimeoutMs`, or set `.meta({ timeoutMs })` per-route.",
  })
}

function withTimeout<T>(promise: PromiseLike<T>, ms: number): Promise<T> {
  if (ms >= 1000) {
    return new Promise<T>((resolve, reject) => {
      const entry = new TimeoutEntry(Date.now() + ms, ms, reject)
      coarseTimeouts.add(entry)
      startCoarseWheel()
      Promise.resolve(promise).then(
        (v) => {
          coarseTimeouts.delete(entry)
          resolve(v)
        },
        (err) => {
          coarseTimeouts.delete(entry)
          reject(err)
        },
      )
    })
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(timeoutError(ms))
    }, ms)
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      ;(timer as { unref: () => void }).unref()
    }
    Promise.resolve(promise).then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

// app()

export function app(config: AppConfig = {}): HyperApp {
  const security: SecurityDefaults = {
    headers: config.security?.headers ?? DEFAULT_SECURITY.headers,
    bodyLimitBytes: config.security?.bodyLimitBytes ?? DEFAULT_SECURITY.bodyLimitBytes,
    rejectProtoKeys: config.security?.rejectProtoKeys ?? DEFAULT_SECURITY.rejectProtoKeys,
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
      const built: import("./types.ts").RouteGroup =
        typeof (g as { _buildGroup?: unknown })._buildGroup === "function"
          ? (g as unknown as { _buildGroup: () => import("./types.ts").RouteGroup })._buildGroup()
          : (g as import("./types.ts").RouteGroup)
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
  const blueprint: ContextBlueprint = { decorators, derives }

  let bootedPromise: Promise<BootedState> | null = null
  let bootedError: unknown = null
  let bootedCache: BootedState | null =
    !envRequired && decorators.length === 0 && !hasBootPlugins
      ? new BootedState({}, {}, noopAsync, blueprint)
      : null

  const boot = async (): Promise<BootedState> => {
    const envLayers: StandardSchemaV1[] = []
    if (config.env?.schema) envLayers.push(config.env.schema as StandardSchemaV1)
    const env = await parseEnv(envLayers, config.env?.source)

    const { ctx: staticCtx, dispose } = await resolveStaticContext(blueprint, env)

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
    }

    return new BootedState(env, staticCtx, dispose, blueprint)
  }

  const ensureBootedAsync = async (): Promise<BootedState> => {
    if (bootedCache !== null) return bootedCache
    if (bootedError !== null) throw bootedError
    if (bootedPromise === null) {
      bootedPromise = boot().then(
        (s) => {
          bootedCache = s
          return s
        },
        (e) => {
          bootedError = e
          throw e
        },
      )
    }
    return bootedPromise
  }

  const rejectMethodOverride = security.rejectMethodOverride
  const useHeaders = security.headers
  const hstsEnv = security.hstsEnv
  const bodyLimitBytes = security.bodyLimitBytes
  const rejectProtoKeys = security.rejectProtoKeys
  const hasLifecycleHooks = hooks.hasBefore || hooks.hasAfter || hooks.hasOnError

  // Execute a matched CompiledRoute synchronously on the sync fast path.
  const dispatchMatched = (
    cr: CompiledRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
  ): Response | Promise<Response> => {
    // Ultra-fast synchronous path: no lifecycle hooks, no derives, no schemas/body.
    if (!hasLifecycleHooks && !hasDerives && !cr.hasAnyInput) {
      try {
        const out = cr.zeroArg
          ? (cr.handler as unknown as () => HandlerReturn | Promise<HandlerReturn>)()
          : cr.handler(new RequestContext(req, params, booted.staticCtx as unknown as AppContext))
        if (isThenable<HandlerReturn>(out)) {
          const p = cr.timeoutMs > 0 ? withTimeout(out, cr.timeoutMs) : Promise.resolve(out)
          return p.then(
            (val) =>
              finalizeFast(
                coerce(val, useHeaders),
                https,
                useHeaders,
                hstsEnv,
                cr.routeOverrides,
                cr.hasMiddleware,
              ),
            (e) => handleErrorSync(e, https, useHeaders, hstsEnv),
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
        return handleErrorSync(e, https, useHeaders, hstsEnv)
      }
    }

    // General async pipeline (handles schemas, body, derives, hooks).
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
      bodyLimitBytes,
      rejectProtoKeys,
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

  // Fallback fetch() entry point; returns synchronously on sync routes.
  const fetch = (req: Request): Response | Promise<Response> => {
    const rawUrl = req.url
    const https = isHttpsUrl(rawUrl)

    if (bootedCache === null) {
      return ensureBootedAsync().then(
        (b) => fetchWarm(req, rawUrl, https, b),
        (e) => handleErrorSync(e, https, useHeaders, hstsEnv),
      )
    }
    return fetchWarm(req, rawUrl, https, bootedCache)
  }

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
        return finalizeSlow(methodOverrideRejected(bad), https, useHeaders, hstsEnv, null)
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
    for (let i = 0; i < hooks.preRoute.length; i++) {
      const r = await hooks.preRoute[i]!({ req })
      if (r instanceof Response) {
        return finalizeSlow(r, https, useHeaders, hstsEnv, null)
      }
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

    // O(1) static map fast path (zero MatchResult allocation).
    const staticHit = router.findStatic(method, pathname)
    if (staticHit !== null) {
      return dispatchWithEnv(staticHit, EMPTY_PARAMS, req, https, booted)
    }

    const match = router.find(method as HttpMethod, pathname)
    if (match === null) {
      return finalizeSlow(notFoundRouteResponse(method, pathname), https, useHeaders, hstsEnv, null)
    }
    return dispatchWithEnv(match.route, match.params, req, https, booted)
  }

  // Build native Bun.serve({ routes }) map with compiled per-route handlers.
  const routes = buildBunRoutes(
    compiledRoutes,
    fetch,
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
    bodyLimitBytes,
    rejectProtoKeys,
  )

  const invoke = async (input: InvokeInput): Promise<InvokeResult> => {
    const rawPath = input.path.startsWith("/") ? input.path : `/${input.path}`
    const resolvedPath = input.params
      ? rawPath.replace(/:([A-Za-z0-9_]+)/g, (_, k: string) => {
          const v = input.params?.[k]
          if (v === undefined) throw new Error(`invoke: missing path param :${k}`)
          return encodeURIComponent(v)
        })
      : rawPath
    const url = new URL(`http://local${resolvedPath}`)
    if (input.query) {
      for (const [k, v] of Object.entries(input.query)) {
        if (v !== undefined) url.searchParams.set(k, String(v))
      }
    }
    const init: RequestInit = {
      method: input.method,
      ...(input.headers ? { headers: input.headers } : {}),
      ...(input.body !== undefined && hasBody(input.method)
        ? {
            body: typeof input.body === "string" ? input.body : JSON.stringify(input.body),
            headers: {
              "content-type": "application/json",
              ...(input.headers ?? {}),
            },
          }
        : {}),
    }
    const req = new Request(url, init)
    const res = await fetch(req)
    const ct = res.headers.get("content-type") ?? ""
    const data = ct.includes("application/json") ? await res.json() : await res.text()
    return { status: res.status, data, headers: res.headers }
  }

  const toOpenAPIFn = (cfg: OpenAPIManifestConfig = {}): OpenAPIManifest =>
    toOpenAPI(allRoutes, cfg)
  const toMCPFn = (): MCPManifest => toMCPManifest(allRoutes)
  const toClientFn = (): ClientManifest => toClientManifest(allRoutes)

  let disposed = false
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    if (bootedCache !== null) {
      await bootedCache.dispose()
    }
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

// Full async pipeline (handles schemas, body, derives, lifecycle hooks).

function collectPlainRouter(router: import("./types.ts").PlainRouterConfig, out: Route[]): void {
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
      collectPlainRouter(v as import("./types.ts").PlainRouterConfig, out)
    }
  }
}

async function dispatchFullAsync(
  cr: CompiledRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  booted: BootedState,
  hooks: HookPlugins,
  hasDerives: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
  bodyLimitBytes: number,
  rejectProtoKeys: boolean,
): Promise<Response> {
  const ctx = (hasDerives
    ? await applyDeriveSync(booted.blueprint, booted.staticCtx, booted.env, req)
    : booted.staticCtx) as unknown as AppContext

  try {
    if (hooks.hasBefore) {
      for (let i = 0; i < hooks.before.length; i++) {
        const r = hooks.before[i]!({ req, ctx, route: cr.route })
        if (isThenable(r)) await r
      }
    }

    let res: Response
    if (!cr.hasAnyInput) {
      const out = cr.zeroArg
        ? (cr.handler as unknown as () => HandlerReturn | Promise<HandlerReturn>)()
        : cr.handler(new RequestContext(req, params, ctx))
      const resolved = isThenable<HandlerReturn>(out)
        ? cr.timeoutMs > 0
          ? await withTimeout(out, cr.timeoutMs)
          : await out
        : out
      res = coerce(resolved, useHeaders)
    } else {
      const resPromiseOrSync = runPipelineBody(
        cr,
        params,
        req,
        ctx,
        bodyLimitBytes,
        rejectProtoKeys,
        useHeaders,
      )
      res = isThenable<Response>(resPromiseOrSync)
        ? cr.timeoutMs > 0
          ? await withTimeout(resPromiseOrSync, cr.timeoutMs)
          : await resPromiseOrSync
        : resPromiseOrSync
    }

    if (hooks.hasAfter) {
      for (let i = 0; i < hooks.after.length; i++) {
        const r = hooks.after[i]!({ req, ctx, res, route: cr.route })
        if (isThenable(r)) await r
      }
    }

    return finalizeFast(
      res,
      https,
      useHeaders,
      hstsEnv,
      cr.routeOverrides,
      cr.hasMiddleware || hooks.hasAfter,
    )
  } catch (e) {
    if (hooks.hasOnError) {
      for (let i = 0; i < hooks.onError.length; i++) {
        const r = hooks.onError[i]!({ req, ctx, error: e, route: cr.route })
        if (isThenable(r)) await r
      }
    }
    return handleErrorSync(e, https, useHeaders, hstsEnv)
  }
}

function bodyTooLargeError(actual: number, limit: number): HyperError {
  return new HyperError({
    status: 413,
    code: "body_too_large",
    message: `Request body exceeds the ${limit}-byte limit (got ${actual} bytes).`,
    why: "Hyper caps request bodies by default to prevent memory-exhaustion DoS.",
    fix: "Send a smaller payload, or raise the limit via `app({ security: { bodyLimitBytes } })`.",
  })
}

function invalidJsonError(err: unknown): HyperError {
  return new HyperError({
    status: 400,
    code: "invalid_json",
    message: "Request body is not valid JSON.",
    why: err instanceof Error ? err.message : String(err),
    fix: "Ensure the payload is well-formed JSON and the Content-Type header matches.",
  })
}

const ASYNC_ITER: typeof Symbol.asyncIterator = Symbol.asyncIterator
const OBJECT_PROTO: object = Object.prototype

/**
 * True when `out` is a plain object literal with no async/streaming duck-type
 * hooks (`then`, `stream`, `Symbol.asyncIterator`). Uses `Object.getPrototypeOf`
 * rather than reading `.constructor` so Bun AOT avoids a polymorphic property read.
 */
function isPlainJsonObject(out: object): boolean {
  if (Object.getPrototypeOf(out) !== OBJECT_PROTO) return false
  const o = out as {
    then?: unknown
    stream?: unknown
    [Symbol.asyncIterator]?: unknown
  }
  return o.then === undefined && o.stream === undefined && o[ASYNC_ITER] === undefined
}

/**
 * Single-pass response finish for minimal-security non-string returns
 * (caller already fast-pathed `typeof out === "string"` inline).
 */
function finishMinimalNonString(
  out: HandlerReturn | Promise<HandlerReturn>,
  timeoutMs: number,
): Response | Promise<Response> {
  if (out === undefined || out === null) return new Response(null, INIT_NO_CONTENT_204_MINIMAL)
  if (typeof out === "object") {
    if (Array.isArray(out) || isPlainJsonObject(out)) return Response.json(out)
    if (out instanceof Response) return out
  }
  if (isThenable<HandlerReturn>(out)) {
    const p = timeoutMs > 0 ? withTimeout(out, timeoutMs) : Promise.resolve(out)
    return p.then(
      (v) => coerce(v, false),
      (e) => handleErrorSync(e, false, false, false),
    )
  }
  return coerce(out, false)
}

/**
 * Single-pass response finish for secure-by-default HTTP non-string returns
 * where `!https && routeOverrides === null`.
 */
function finishDirectSecureNonString(
  out: HandlerReturn | Promise<HandlerReturn>,
  timeoutMs: number,
  hstsEnv: string | false,
  mayMutateHeaders: boolean,
): Response | Promise<Response> {
  if (out === undefined || out === null) return new Response(null, INIT_NO_CONTENT_204)
  if (typeof out === "object") {
    if (Array.isArray(out) || isPlainJsonObject(out)) return Response.json(out, INIT_JSON_200)
    if (!mayMutateHeaders && out instanceof Response && consumePrebakedFlag(out)) {
      return out
    }
  }
  if (isThenable<HandlerReturn>(out)) {
    const p = timeoutMs > 0 ? withTimeout(out, timeoutMs) : Promise.resolve(out)
    return p.then(
      (v) => finalizeFast(coerce(v, true), false, true, hstsEnv, null, mayMutateHeaders),
      (e) => handleErrorSync(e, false, true, hstsEnv),
    )
  }
  return finalizeFast(coerce(out, true), false, true, hstsEnv, null, mayMutateHeaders)
}

/** Cold continuation when a Standard Schema body validator returns a Promise. */
async function finishPostAsyncValidation(
  pending: PromiseLike<StandardSchemaV1Result<unknown>>,
  cr: CompiledRoute,
  ictx: RequestContext,
  https: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
): Promise<Response> {
  try {
    const result = await pending
    if (result.issues && result.issues.length > 0) {
      throw new SchemaValidationError(result.issues)
    }
    ictx.body = (result as { value: unknown }).value
    const out = cr.handler(ictx)
    const resolved = isThenable<HandlerReturn>(out)
      ? cr.timeoutMs > 0
        ? await withTimeout(out, cr.timeoutMs)
        : await out
      : out
    return finalizeFast(
      coerce(resolved, useHeaders),
      https,
      useHeaders,
      hstsEnv,
      cr.routeOverrides,
      cr.hasMiddleware,
    )
  } catch (e) {
    return handleErrorSync(e, https, useHeaders, hstsEnv)
  }
}

async function runPipelineBody(
  cr: CompiledRoute,
  params: Record<string, string>,
  req: Request,
  ctx: AppContext,
  bodyLimitBytes: number,
  rejectProtoKeys: boolean,
  useHeaders: boolean,
): Promise<Response> {
  const parsedParams =
    cr.paramsSchema !== null
      ? ((await parseStandardSync(cr.paramsSchema, params)) as Record<string, string>)
      : params

  const ictx = new RequestContext(req, parsedParams, ctx)

  if (cr.querySchema !== null) {
    ictx._query = await parseStandardSync(cr.querySchema, parseQueryFromRawUrl(req.url))
  }

  if (cr.hasBodyMethod) {
    const raw = await parseBodyAuto(req, { maxBytes: bodyLimitBytes, rejectProtoKeys })
    ictx.body = cr.bodySchema !== null ? await parseStandardSync(cr.bodySchema, raw) : raw
  }

  if (cr.headersSchema !== null) {
    const headerInput: Record<string, string> = {}
    req.headers.forEach((v, k) => {
      headerInput[k] = v
    })
    const extra = ictx._ensureExtra()
    extra.headers = await parseStandardSync(cr.headersSchema, headerInput)
    extra.hasHeaders = true
  }

  const result = await cr.handler(ictx)
  return coerce(result, useHeaders)
}

// Native Bun.serve({ routes }) compilation.

type BunRequestWithParams = Request & { readonly params?: Record<string, string> }

/** Concrete path bucket so Bun AOT keeps `CompiledRoute` element types monomorphic. */
class PathGroup {
  readonly path: string
  readonly routes: CompiledRoute[]
  constructor(path: string, first: CompiledRoute) {
    this.path = path
    this.routes = [first]
  }
}

/** Flat top-level closure for zero-arg minimal-security Bun native routes (no outer scope Box). */
function compileZeroArgMinimalHandler(
  fn: () => HandlerReturn | Promise<HandlerReturn>,
  timeoutMs: number,
): BunRouteHandler {
  return (): Response | Promise<Response> => {
    try {
      const out = fn()
      if (typeof out === "string") return new Response(out)
      if (out !== null && typeof out === "object" && isPlainJsonObject(out)) {
        return Response.json(out)
      }
      return finishMinimalNonString(out, timeoutMs)
    } catch (e) {
      return handleErrorSync(e, false, false, false)
    }
  }
}

/** Flat top-level closure for 1-arg / parameterized minimal-security Bun native routes. */
function compileMinimalHandler(
  fn: RouteHandler,
  staticCtx: AppContext,
  timeoutMs: number,
  isParameterized: boolean,
): BunRouteHandler {
  if (isParameterized) {
    return (req: Request): Response | Promise<Response> => {
      try {
        const params = (req as BunRequestWithParams).params ?? EMPTY_PARAMS
        const out = fn(new RequestContext(req, params, staticCtx))
        if (typeof out === "string") return new Response(out)
        if (out !== null && typeof out === "object" && isPlainJsonObject(out)) {
          return Response.json(out)
        }
        return finishMinimalNonString(out, timeoutMs)
      } catch (e) {
        return handleErrorSync(e, false, false, false)
      }
    }
  }
  return (req: Request): Response | Promise<Response> => {
    try {
      const out = fn(new RequestContext(req, EMPTY_PARAMS, staticCtx))
      if (typeof out === "string") return new Response(out)
      if (out !== null && typeof out === "object" && isPlainJsonObject(out)) {
        return Response.json(out)
      }
      return finishMinimalNonString(out, timeoutMs)
    } catch (e) {
      return handleErrorSync(e, false, false, false)
    }
  }
}

const ASYNC_VALIDATION: unique symbol = Symbol("async")

function validateSyncOrAsync(
  std: StandardSchemaV1Props<unknown, unknown>,
  input: unknown,
): unknown {
  const r = std.validate(input)
  if (isThenable<StandardSchemaV1Result<unknown>>(r)) return ASYNC_VALIDATION
  if (r.issues && r.issues.length > 0) throw new SchemaValidationError(r.issues)
  return (r as { value: unknown }).value
}

function finishCompiledOutput(
  out: HandlerReturn | Promise<HandlerReturn>,
  https: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
  routeOverrides: Record<string, string> | null,
  mayMutateHeaders: boolean,
  timeoutMs: number,
): Response | Promise<Response> {
  if (!useHeaders) {
    if (typeof out === "string") return new Response(out)
    if (out !== null && typeof out === "object" && isPlainJsonObject(out)) {
      return Response.json(out)
    }
    return finishMinimalNonString(out, timeoutMs)
  }
  return finishSecureOutput(out, https, true, hstsEnv, routeOverrides, mayMutateHeaders, timeoutMs)
}

/** Flat top-level closure for sync-validated non-body Bun native routes (params/query/headers). */
function compileValidatedNoBodyHandler(
  cr: CompiledRoute,
  handlerFn: RouteHandler,
  staticCtx: AppContext,
  timeoutMs: number,
  paramsStandard: StandardSchemaV1Props<unknown, unknown> | null,
  queryStandard: StandardSchemaV1Props<unknown, unknown> | null,
  headersStandard: StandardSchemaV1Props<unknown, unknown> | null,
  isParameterized: boolean,
  useHeaders: boolean,
  rejectMethodOverride: boolean,
  hstsEnv: string | false,
  routeOverrides: Record<string, string> | null,
  mayMutateHeaders: boolean,
  warmBooted: BootedState,
  dispatchWithEnv: (
    cr: CompiledRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
  ) => Response | Promise<Response>,
): BunRouteHandler {
  const checkUrl = rejectMethodOverride || hstsEnv !== false
  return (req: Request): Response | Promise<Response> => {
    let https = false
    const rawUrl = checkUrl || queryStandard !== null ? req.url : ""
    if (checkUrl) {
      https = hstsEnv !== false && isHttpsUrl(rawUrl)
      if (rejectMethodOverride) {
        const bad = checkMethodOverride(req, rawUrl, rawUrl.indexOf("?"))
        if (bad !== null) {
          return finalizeSlow(methodOverrideRejected(bad), https, useHeaders, hstsEnv, null)
        }
      }
    }
    const rawParams = isParameterized
      ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS)
      : EMPTY_PARAMS
    try {
      let validatedParams = rawParams
      if (paramsStandard !== null) {
        const v = validateSyncOrAsync(paramsStandard, rawParams)
        if (v === ASYNC_VALIDATION) return dispatchWithEnv(cr, rawParams, req, https, warmBooted)
        validatedParams = v as Record<string, string>
      }
      let validatedQuery: unknown = QUERY_UNSET
      if (queryStandard !== null) {
        const v = validateSyncOrAsync(queryStandard, parseQueryFromRawUrl(rawUrl))
        if (v === ASYNC_VALIDATION) return dispatchWithEnv(cr, rawParams, req, https, warmBooted)
        validatedQuery = v
      }
      let validatedHeaders: unknown
      if (headersStandard !== null) {
        const headerInput: Record<string, string> = {}
        req.headers.forEach((val, k) => {
          headerInput[k] = val
        })
        const v = validateSyncOrAsync(headersStandard, headerInput)
        if (v === ASYNC_VALIDATION) return dispatchWithEnv(cr, rawParams, req, https, warmBooted)
        validatedHeaders = v
      }
      const ictx = new RequestContext(req, validatedParams, staticCtx)
      if (queryStandard !== null) ictx._query = validatedQuery
      if (headersStandard !== null) {
        const extra = ictx._ensureExtra()
        extra.headers = validatedHeaders
        extra.hasHeaders = true
      }
      return finishCompiledOutput(
        handlerFn(ictx),
        https,
        useHeaders,
        hstsEnv,
        routeOverrides,
        mayMutateHeaders,
        timeoutMs,
      )
    } catch (e) {
      return handleErrorSync(e, https, useHeaders, hstsEnv)
    }
  }
}

/** Flat top-level closure for JSON POST/PUT/PATCH Bun native routes (minimal & secure). */
function compileJsonPostHandler(
  cr: CompiledRoute,
  handlerFn: RouteHandler,
  staticCtx: AppContext,
  timeoutMs: number,
  paramsStandard: StandardSchemaV1Props<unknown, unknown> | null,
  queryStandard: StandardSchemaV1Props<unknown, unknown> | null,
  bodyStandard: StandardSchemaV1Props<unknown, unknown> | null,
  bodyLimitBytes: number,
  rejectProtoKeys: boolean,
  isParameterized: boolean,
  useHeaders: boolean,
  rejectMethodOverride: boolean,
  hstsEnv: string | false,
  routeOverrides: Record<string, string> | null,
  mayMutateHeaders: boolean,
  warmBooted: BootedState,
  dispatchWithEnv: (
    cr: CompiledRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
  ) => Response | Promise<Response>,
): BunRouteHandler {
  const checkUrl = rejectMethodOverride || hstsEnv !== false
  const onInvalidJsonHttp = (err: unknown): Response =>
    handleErrorSync(invalidJsonError(err), false, useHeaders, hstsEnv)

  if (
    !checkUrl &&
    !useHeaders &&
    paramsStandard === null &&
    queryStandard === null &&
    bodyStandard === null &&
    !isParameterized
  ) {
    return (req: Request): Response | Promise<Response> => {
      const h = req.headers
      const ct = h.get("content-type")
      const clHeader = ct !== null && ct.indexOf("json") !== -1 ? h.get("content-length") : null
      if (clHeader === null) return dispatchWithEnv(cr, EMPTY_PARAMS, req, false, warmBooted)
      const cl = +clHeader
      if (cl > bodyLimitBytes) {
        return handleErrorSync(bodyTooLargeError(cl, bodyLimitBytes), false, false, false)
      }
      if (!(cl > 0)) return dispatchWithEnv(cr, EMPTY_PARAMS, req, false, warmBooted)
      return req.json().then((parsed: unknown): Response | Promise<Response> => {
        try {
          if (rejectProtoKeys) assertNoProtoKeys(parsed)
          const out = handlerFn(new RequestContext(req, EMPTY_PARAMS, staticCtx, parsed))
          if (typeof out === "string") return new Response(out)
          if (out !== null && typeof out === "object" && isPlainJsonObject(out)) {
            return Response.json(out)
          }
          return finishMinimalNonString(out, timeoutMs)
        } catch (e) {
          return handleErrorSync(e, false, false, false)
        }
      }, onInvalidJsonHttp)
    }
  }

  const onInvalidJsonHttps = (err: unknown): Response =>
    handleErrorSync(invalidJsonError(err), true, useHeaders, hstsEnv)

  return (req: Request): Response | Promise<Response> => {
    let https = false
    const h = req.headers
    const rawUrl = checkUrl || queryStandard !== null ? req.url : ""
    if (checkUrl) {
      https = hstsEnv !== false && isHttpsUrl(rawUrl)
      if (rejectMethodOverride) {
        const bad = checkMethodOverride(req, rawUrl, rawUrl.indexOf("?"))
        if (bad !== null) {
          return finalizeSlow(methodOverrideRejected(bad), https, useHeaders, hstsEnv, null)
        }
      }
    }
    const rawParams = isParameterized
      ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS)
      : EMPTY_PARAMS
    const ct = h.get("content-type")
    const clHeader = ct !== null && ct.indexOf("json") !== -1 ? h.get("content-length") : null
    if (clHeader === null) return dispatchWithEnv(cr, rawParams, req, https, warmBooted)
    const cl = +clHeader
    if (!(cl > 0)) return dispatchWithEnv(cr, rawParams, req, https, warmBooted)

    let validatedParams = rawParams
    let validatedQuery: unknown = QUERY_UNSET
    if (paramsStandard !== null || queryStandard !== null) {
      try {
        if (paramsStandard !== null) {
          const v = validateSyncOrAsync(paramsStandard, rawParams)
          if (v === ASYNC_VALIDATION) return dispatchWithEnv(cr, rawParams, req, https, warmBooted)
          validatedParams = v as Record<string, string>
        }
        if (queryStandard !== null) {
          const v = validateSyncOrAsync(queryStandard, parseQueryFromRawUrl(rawUrl))
          if (v === ASYNC_VALIDATION) return dispatchWithEnv(cr, rawParams, req, https, warmBooted)
          validatedQuery = v
        }
      } catch (e) {
        return handleErrorSync(e, https, useHeaders, hstsEnv)
      }
    }

    if (cl > bodyLimitBytes) {
      return handleErrorSync(bodyTooLargeError(cl, bodyLimitBytes), https, useHeaders, hstsEnv)
    }

    return req.json().then(
      (parsed: unknown): Response | Promise<Response> => {
        try {
          if (rejectProtoKeys) assertNoProtoKeys(parsed)
          let bodyVal: unknown = parsed
          if (bodyStandard !== null) {
            const result = bodyStandard.validate(parsed)
            if (isThenable<StandardSchemaV1Result<unknown>>(result)) {
              const ictx = new RequestContext(req, validatedParams, staticCtx)
              if (queryStandard !== null) ictx._query = validatedQuery
              return finishPostAsyncValidation(result, cr, ictx, https, useHeaders, hstsEnv)
            }
            if (result.issues && result.issues.length > 0) {
              throw new SchemaValidationError(result.issues)
            }
            bodyVal = (result as { value: unknown }).value
          }
          const ictx = new RequestContext(req, validatedParams, staticCtx, bodyVal)
          if (queryStandard !== null) ictx._query = validatedQuery
          return finishCompiledOutput(
            handlerFn(ictx),
            https,
            useHeaders,
            hstsEnv,
            routeOverrides,
            mayMutateHeaders,
            timeoutMs,
          )
        } catch (e) {
          return handleErrorSync(e, https, useHeaders, hstsEnv)
        }
      },
      https ? onInvalidJsonHttps : onInvalidJsonHttp,
    )
  }
}

/** Shared secure-output completion used by top-level secure route factories. */
function finishSecureOutput(
  out: HandlerReturn | Promise<HandlerReturn>,
  https: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
  routeOverrides: Record<string, string> | null,
  mayMutateHeaders: boolean,
  timeoutMs: number,
): Response | Promise<Response> {
  if (useHeaders && routeOverrides === null && !https) {
    if (typeof out === "string") return new Response(out, INIT_TEXT_200)
    return finishDirectSecureNonString(out, timeoutMs, hstsEnv, mayMutateHeaders)
  }
  if (isThenable<HandlerReturn>(out)) {
    const p = timeoutMs > 0 ? withTimeout(out, timeoutMs) : Promise.resolve(out)
    return p.then(
      (v) =>
        finalizeFast(
          coerce(v, useHeaders),
          https,
          useHeaders,
          hstsEnv,
          routeOverrides,
          mayMutateHeaders,
        ),
      (e) => handleErrorSync(e, https, useHeaders, hstsEnv),
    )
  }
  return finalizeFast(
    coerce(out, useHeaders),
    https,
    useHeaders,
    hstsEnv,
    routeOverrides,
    mayMutateHeaders,
  )
}

/** Flat top-level closure for zero-arg secure-by-default Bun native routes. */
function compileZeroArgSecureHandler(
  fn: () => HandlerReturn | Promise<HandlerReturn>,
  timeoutMs: number,
  hstsEnv: string | false,
  mayMutateHeaders: boolean,
): BunRouteHandler {
  return (req: Request): Response | Promise<Response> => {
    const rawUrl = req.url
    const https = hstsEnv !== false && isHttpsUrl(rawUrl)
    const bad = checkMethodOverride(req, rawUrl, rawUrl.indexOf("?"))
    if (bad !== null) {
      return finalizeSlow(methodOverrideRejected(bad), https, true, hstsEnv, null)
    }
    try {
      const out = fn()
      if (!https) {
        if (typeof out === "string") return new Response(out, INIT_TEXT_200)
        if (out !== null && typeof out === "object" && isPlainJsonObject(out)) {
          return Response.json(out, INIT_JSON_200)
        }
        return finishDirectSecureNonString(out, timeoutMs, hstsEnv, mayMutateHeaders)
      }
      return finishSecureOutput(out, true, true, hstsEnv, null, mayMutateHeaders, timeoutMs)
    } catch (e) {
      return handleErrorSync(e, https, true, hstsEnv)
    }
  }
}

/** Flat top-level closure for 1-arg / parameterized secure-by-default Bun native routes. */
function compileSecureHandler(
  fn: RouteHandler,
  staticCtx: AppContext,
  timeoutMs: number,
  hstsEnv: string | false,
  mayMutateHeaders: boolean,
  isParameterized: boolean,
): BunRouteHandler {
  if (isParameterized) {
    return (req: Request): Response | Promise<Response> => {
      const rawUrl = req.url
      const https = hstsEnv !== false && isHttpsUrl(rawUrl)
      const bad = checkMethodOverride(req, rawUrl, rawUrl.indexOf("?"))
      if (bad !== null) {
        return finalizeSlow(methodOverrideRejected(bad), https, true, hstsEnv, null)
      }
      try {
        const params = (req as BunRequestWithParams).params ?? EMPTY_PARAMS
        const out = fn(new RequestContext(req, params, staticCtx))
        if (!https) {
          if (typeof out === "string") return new Response(out, INIT_TEXT_200)
          if (out !== null && typeof out === "object" && isPlainJsonObject(out)) {
            return Response.json(out, INIT_JSON_200)
          }
          return finishDirectSecureNonString(out, timeoutMs, hstsEnv, mayMutateHeaders)
        }
        return finishSecureOutput(out, true, true, hstsEnv, null, mayMutateHeaders, timeoutMs)
      } catch (e) {
        return handleErrorSync(e, https, true, hstsEnv)
      }
    }
  }
  return (req: Request): Response | Promise<Response> => {
    const rawUrl = req.url
    const https = hstsEnv !== false && isHttpsUrl(rawUrl)
    const bad = checkMethodOverride(req, rawUrl, rawUrl.indexOf("?"))
    if (bad !== null) {
      return finalizeSlow(methodOverrideRejected(bad), https, true, hstsEnv, null)
    }
    try {
      const out = fn(new RequestContext(req, EMPTY_PARAMS, staticCtx))
      if (!https) {
        if (typeof out === "string") return new Response(out, INIT_TEXT_200)
        return finishDirectSecureNonString(out, timeoutMs, hstsEnv, mayMutateHeaders)
      }
      return finishSecureOutput(out, true, true, hstsEnv, null, mayMutateHeaders, timeoutMs)
    } catch (e) {
      return handleErrorSync(e, https, true, hstsEnv)
    }
  }
}

function buildBunRoutes(
  compiledRoutes: readonly CompiledRoute[],
  fetch: (req: Request) => Response | Promise<Response>,
  getBooted: () => BootedState | null,
  ensureBootedAsync: () => Promise<BootedState>,
  dispatchWithEnv: (
    cr: CompiledRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
  ) => Response | Promise<Response>,
  hooks: HookPlugins,
  hasLifecycleHooks: boolean,
  hasDerives: boolean,
  envRequired: boolean,
  rejectMethodOverride: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
  bodyLimitBytes: number,
  rejectProtoKeys: boolean,
): BunRoutes {
  const map: BunRoutes = {}
  const groups: PathGroup[] = []
  const groupIndex = new Map<string, number>()
  for (let i = 0; i < compiledRoutes.length; i++) {
    const cr = compiledRoutes[i]!
    const idx = groupIndex.get(cr.path)
    if (idx !== undefined) {
      const bucket = groups[idx]!.routes
      for (let j = 0; j < bucket.length; j++) {
        if (bucket[j]!.method === cr.method) {
          throw new Error(`Duplicate route: ${cr.method} ${cr.path}`)
        }
      }
      bucket.push(cr)
    } else {
      groupIndex.set(cr.path, groups.length)
      groups.push(new PathGroup(cr.path, cr))
    }
  }

  const warmBooted = getBooted()

  /**
   * Compile a single-closure specialized native verb handler mounted directly
   * onto `Bun.serve({ routes: { [path]: { [VERB]: handler } } })`.
   *
   * Bun dispatches the HTTP verb natively in Rust before entering JS (zero `req.method`
   * FFI calls, zero JS MethodSlots lookups on multi-verb paths) and automatically
   * falls through unmatched verbs to `fetch()` where Hyper emits its exact JSON
   * 404 + security headers + method-override check.
   */
  const compileVerbHandler = (cr: CompiledRoute, isParameterized: boolean): BunRouteHandler => {
    // Fast path 1: warm boot, no hooks/derives/env, no schemas/body.
    if (
      warmBooted !== null &&
      !hasLifecycleHooks &&
      !hasDerives &&
      !envRequired &&
      !cr.hasAnyInput
    ) {
      const staticCtx = warmBooted.staticCtx as unknown as AppContext
      const fn = cr.handler
      const zeroArgFn = fn as unknown as () => HandlerReturn | Promise<HandlerReturn>
      const routeOverrides = cr.routeOverrides
      const mayMutateHeaders = cr.hasMiddleware
      const timeoutMs = cr.timeoutMs

      // Fast path 1a: minimal security, zero-arg handler (no req FFI reads).
      if (!rejectMethodOverride && !useHeaders && hstsEnv === false && cr.zeroArg) {
        return compileZeroArgMinimalHandler(zeroArgFn, timeoutMs)
      }

      // Fast path 1b: minimal security, parameterized or 1-arg handler.
      if (!rejectMethodOverride && !useHeaders && hstsEnv === false) {
        return compileMinimalHandler(fn, staticCtx, timeoutMs, isParameterized)
      }

      // Fast path 1c: secure-by-default specialized flat closures.
      const isZeroArg = cr.zeroArg
      const checkUrl = rejectMethodOverride || hstsEnv !== false
      const canDirectPrebake = useHeaders && routeOverrides === null

      if (isZeroArg && canDirectPrebake && rejectMethodOverride) {
        return compileZeroArgSecureHandler(zeroArgFn, timeoutMs, hstsEnv, mayMutateHeaders)
      }

      if (!isZeroArg && canDirectPrebake && rejectMethodOverride) {
        return compileSecureHandler(
          fn,
          staticCtx,
          timeoutMs,
          hstsEnv,
          mayMutateHeaders,
          isParameterized,
        )
      }

      return (req: Request): Response | Promise<Response> => {
        let https = false
        if (checkUrl) {
          const rawUrl = req.url
          https = hstsEnv !== false && isHttpsUrl(rawUrl)
          if (rejectMethodOverride) {
            const bad = checkMethodOverride(req, rawUrl, rawUrl.indexOf("?"))
            if (bad !== null) {
              return finalizeSlow(methodOverrideRejected(bad), https, useHeaders, hstsEnv, null)
            }
          }
        }
        try {
          const out = isZeroArg
            ? zeroArgFn()
            : fn(
                new RequestContext(
                  req,
                  isParameterized
                    ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS)
                    : EMPTY_PARAMS,
                  staticCtx,
                ),
              )
          return finishSecureOutput(
            out,
            https,
            useHeaders,
            hstsEnv,
            routeOverrides,
            mayMutateHeaders,
            timeoutMs,
          )
        } catch (e) {
          return handleErrorSync(e, https, useHeaders, hstsEnv)
        }
      }
    }

    // Fast path 2: sync-validated non-body routes (GET/HEAD/OPTIONS with params/query/headers schemas).
    if (
      warmBooted !== null &&
      !hasLifecycleHooks &&
      !hasDerives &&
      !envRequired &&
      !cr.hasBodyMethod
    ) {
      return compileValidatedNoBodyHandler(
        cr,
        cr.handler,
        warmBooted.staticCtx as unknown as AppContext,
        cr.timeoutMs,
        cr.paramsSchema !== null ? cr.paramsSchema["~standard"] : null,
        cr.querySchema !== null ? cr.querySchema["~standard"] : null,
        cr.headersSchema !== null ? cr.headersSchema["~standard"] : null,
        isParameterized,
        useHeaders,
        rejectMethodOverride,
        hstsEnv,
        cr.routeOverrides,
        cr.hasMiddleware,
        warmBooted,
        dispatchWithEnv,
      )
    }

    // Fast path 3: single-Promise JSON POST/PUT/PATCH via native req.json().then()
    // (supports sync params, query, and body schemas).
    if (
      warmBooted !== null &&
      !hasLifecycleHooks &&
      !hasDerives &&
      !envRequired &&
      cr.hasBodyMethod &&
      cr.headersSchema === null
    ) {
      return compileJsonPostHandler(
        cr,
        cr.handler,
        warmBooted.staticCtx as unknown as AppContext,
        cr.timeoutMs,
        cr.paramsSchema !== null ? cr.paramsSchema["~standard"] : null,
        cr.querySchema !== null ? cr.querySchema["~standard"] : null,
        cr.bodySchema !== null ? cr.bodySchema["~standard"] : null,
        bodyLimitBytes,
        rejectProtoKeys,
        isParameterized,
        useHeaders,
        rejectMethodOverride,
        hstsEnv,
        cr.routeOverrides,
        cr.hasMiddleware,
        warmBooted,
        dispatchWithEnv,
      )
    }

    // General single-verb compiled path.
    const checkUrl = rejectMethodOverride || hstsEnv !== false
    return (req: Request): Response | Promise<Response> => {
      let https = false
      if (checkUrl) {
        const rawUrl = req.url
        https = hstsEnv !== false && isHttpsUrl(rawUrl)
        if (rejectMethodOverride) {
          const bad = checkMethodOverride(req, rawUrl, rawUrl.indexOf("?"))
          if (bad !== null) {
            return finalizeSlow(methodOverrideRejected(bad), https, useHeaders, hstsEnv, null)
          }
        }
      }
      const params = isParameterized
        ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS)
        : EMPTY_PARAMS
      const booted = getBooted()
      if (booted === null) {
        return ensureBootedAsync().then(
          (b) => dispatchWithEnv(cr, params, req, https, b),
          (e) => handleErrorSync(e, https, useHeaders, hstsEnv),
        )
      }
      return dispatchWithEnv(cr, params, req, https, booted)
    }
  }

  for (let g = 0; g < groups.length; g++) {
    const group = groups[g]!
    const path = group.path
    const list = group.routes
    if (!isBunNativePath(path)) {
      continue
    }

    let allStatic = !hooks.hasPreRoute && list.length > 0
    if (allStatic) {
      for (let i = 0; i < list.length; i++) {
        if (!list[i]!.isStatic) {
          allStatic = false
          break
        }
      }
    }
    if (allStatic && list.length === 1 && list[0]!.staticResponse !== null) {
      map[path] = list[0]!.staticResponse
      continue
    }
    if (allStatic) {
      const methodMap: Record<string, Response> = {}
      for (let i = 0; i < list.length; i++) {
        const cr = list[i]!
        if (cr.staticResponse !== null) methodMap[cr.method] = cr.staticResponse
      }
      map[path] = methodMap
      continue
    }

    const isParameterized = hasPathParams(path)

    if (hooks.hasPreRoute) {
      const slots = new MethodSlots<CompiledRoute>()
      for (let i = 0; i < list.length; i++) slots.set(list[i]!.method, list[i]!)
      map[path] = async (req: Request): Promise<Response> => {
        const rawUrl = req.url
        const https = isHttpsUrl(rawUrl)
        if (rejectMethodOverride) {
          const bad = checkMethodOverride(req, rawUrl, rawUrl.indexOf("?"))
          if (bad !== null) {
            return finalizeSlow(methodOverrideRejected(bad), https, useHeaders, hstsEnv, null)
          }
        }
        const booted = getBooted() ?? (await ensureBootedAsync())
        for (let i = 0; i < hooks.preRoute.length; i++) {
          const r = await hooks.preRoute[i]!({ req })
          if (r instanceof Response) {
            return finalizeSlow(r, https, useHeaders, hstsEnv, null)
          }
        }
        const cr = slots.lookup(req.method)
        if (cr === null) {
          return finalizeSlow(
            notFoundRouteResponse(req.method, path),
            https,
            useHeaders,
            hstsEnv,
            null,
          )
        }
        const params = isParameterized
          ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS)
          : EMPTY_PARAMS
        return dispatchWithEnv(cr, params, req, https, booted)
      }
      continue
    }

    // Mount verbs on Bun's per-method map; explicit HEAD overrides implicit GET->HEAD.
    const methodMap: Record<string, Response | BunRouteHandler> = {}
    let hasExplicitHead = false
    for (let i = 0; i < list.length; i++) {
      if (list[i]!.method === "HEAD") {
        hasExplicitHead = true
        break
      }
    }
    for (let i = 0; i < list.length; i++) {
      const cr = list[i]!
      const entry: Response | BunRouteHandler =
        cr.isStatic && cr.staticResponse !== null
          ? cr.staticResponse
          : compileVerbHandler(cr, isParameterized)
      methodMap[cr.method] = entry
      if (cr.method === "GET" && !hasExplicitHead) {
        methodMap.HEAD = entry
      }
    }
    map[path] = methodMap
  }

  void fetch
  return map
}

// Finalization, error mapping, and URL/query helpers.

function finalizeFast(
  res: Response,
  https: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
  routeOverrides: Record<string, string> | null,
  mayMutateHeaders: boolean,
): Response {
  if (!useHeaders) return res

  // Skip header writes when Response already carries prebaked headers.
  if (!mayMutateHeaders && routeOverrides === null && !https && consumePrebakedFlag(res)) {
    return res
  }
  return finalizeSlow(res, https, useHeaders, hstsEnv, routeOverrides)
}

function finalizeSlow(
  res: Response,
  https: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
  routeOverrides: Record<string, string> | null,
): Response {
  if (!useHeaders) return res
  // Defer reading NODE_ENV until the request is actually HTTPS.
  const needsHsts =
    https && hstsEnv !== false && (process.env.NODE_ENV ?? "development") === hstsEnv

  if (
    routeOverrides === null &&
    !needsHsts &&
    !res.headers.has("server") &&
    res.headers.has("x-content-type-options")
  ) {
    return res
  }

  return applyDefaultHeaders(res, {
    https,
    emitHsts: needsHsts,
    ...(routeOverrides !== null ? { overrides: routeOverrides } : {}),
  })
}

function handleErrorSync(
  e: unknown,
  https: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
): Response {
  const err =
    e instanceof SchemaValidationError
      ? schemaToHyperError(e)
      : e instanceof PrototypePollutionError
        ? new HyperError({
            status: 400,
            code: "prototype_pollution_rejected",
            message: e.message,
            why: "Request JSON contained a forbidden prototype-chain key (__proto__, constructor, or prototype).",
            fix: "Remove forbidden keys from the JSON payload.",
          })
        : asHyperError(e)
  return finalizeFast(errorResponse(err), https, useHeaders, hstsEnv, null, false)
}

function schemaToHyperError(e: SchemaValidationError): HyperError {
  return new HyperError({
    status: 400,
    code: "validation_failed",
    message: "Request failed validation.",
    why: "One or more inputs did not match the declared schema.",
    fix: "Check the `details` field for per-field issues and correct the payload.",
    details: {
      issues: e.issues.map((i) => ({
        path: i.path ? i.path.map((seg) => String(seg)) : [],
        message: i.message,
      })),
    },
  })
}

function checkMethodOverride(req: Request, rawUrl: string, qIdx: number): string | null {
  const badHeader = findMethodOverrideHeader(req.headers)
  if (badHeader !== null) return badHeader
  if (qIdx >= 0 && urlHasQueryKey(rawUrl, qIdx, "_method")) {
    return "_method"
  }
  return null
}

function methodOverrideRejected(which: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        status: 400,
        code: "method_override_rejected",
        message: `Hyper refuses to honor method override via '${which}'.`,
        why: "Method overrides are a CSRF/verb-smuggling vector and are disabled by default.",
        fix: "Call the endpoint with the real HTTP verb. If you really need overrides, set `app({ security: { rejectMethodOverride: false } })`.",
      },
    }),
    { status: 400, headers: { "content-type": "application/json; charset=utf-8" } },
  )
}

function notFoundRouteResponse(method: string, pathname: string): Response {
  return new Response(
    JSON.stringify({
      error: { status: 404, message: `No route for ${method} ${pathname}` },
    }),
    { status: 404, headers: { "content-type": "application/json; charset=utf-8" } },
  )
}

function isHttpsUrl(u: string): boolean {
  return u.length > 5 && u.charCodeAt(4) === 115 /* 's' */ && u.startsWith("https:")
}

function extractPathname(url: string, qIdx: number): string {
  // Fast-path standard http:// (colon at 4) and https:// (colon at 5) without scanning.
  let afterScheme: number
  if (url.charCodeAt(4) === 58 /* ':' */) {
    afterScheme = 7
  } else if (url.charCodeAt(5) === 58 /* ':' */) {
    afterScheme = 8
  } else {
    const schemeEnd = url.indexOf("://")
    if (schemeEnd < 0) return "/"
    afterScheme = schemeEnd + 3
  }
  const pathStart = url.indexOf("/", afterScheme)
  if (pathStart < 0) return "/"
  const hIdx = url.indexOf("#", pathStart)
  const end = qIdx < 0 ? hIdx : hIdx < 0 ? qIdx : qIdx < hIdx ? qIdx : hIdx
  return end < 0 ? url.slice(pathStart) : url.slice(pathStart, end)
}

/**
 * Single-pass ASCII query string parser (no intermediate query substring slice,
 * no extra indexOf scans). Automatically falls back to URLSearchParams when
 * `%` or `+` encoding is encountered.
 */
function parseQueryFromRawUrl(rawUrl: string): Record<string, string> {
  const out: Record<string, string> = {}
  const qStart = rawUrl.indexOf("?")
  if (qStart < 0) return out
  const len = rawUrl.length
  let i = qStart + 1
  if (i >= len) return out

  let keyStart = i
  let eqPos = -1
  for (; i < len; i++) {
    const c = rawUrl.charCodeAt(i)
    if (c === 38 /* & */) {
      if (eqPos >= 0) {
        out[rawUrl.slice(keyStart, eqPos)] = rawUrl.slice(eqPos + 1, i)
      } else if (i > keyStart) {
        out[rawUrl.slice(keyStart, i)] = ""
      }
      keyStart = i + 1
      eqPos = -1
    } else if (c === 61 /* = */ && eqPos < 0) {
      eqPos = i
    } else if (c === 37 /* % */ || c === 43 /* + */) {
      const hash = rawUrl.indexOf("#", qStart)
      const sp = new URLSearchParams(rawUrl.slice(qStart + 1, hash < 0 ? len : hash))
      const decoded: Record<string, string> = {}
      sp.forEach((v, k) => {
        decoded[k] = v
      })
      return decoded
    } else if (c === 35 /* # */) {
      break
    }
  }
  if (eqPos >= 0) {
    out[rawUrl.slice(keyStart, eqPos)] = rawUrl.slice(eqPos + 1, i)
  } else if (i > keyStart) {
    out[rawUrl.slice(keyStart, i)] = ""
  }
  return out
}

function urlHasQueryKey(url: string, qStart: number, key: string): boolean {
  const hash = url.indexOf("#", qStart)
  const qEnd = hash < 0 ? url.length : hash
  const keyLen = key.length
  let i = qStart + 1
  while (i < qEnd) {
    const delim = url.indexOf("&", i)
    const segEnd = delim < 0 || delim >= qEnd ? qEnd : delim
    if (
      i + keyLen <= segEnd &&
      url.startsWith(key, i) &&
      (i + keyLen === segEnd || url.charCodeAt(i + keyLen) === 61) /* '=' */
    ) {
      return true
    }
    if (delim < 0) return false
    i = delim + 1
  }
  return false
}

function hasBody(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS"
}

function makeTestApp(base: AppConfig, overrides: import("./types.ts").TestOverrides): HyperApp {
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

async function noopAsync(): Promise<void> {}
