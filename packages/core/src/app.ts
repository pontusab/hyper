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
import { GroupBuilder, fromPlainRouter } from "./group.ts"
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
import { coerce, consumePrebakedFlag, errorResponse } from "./response.ts"
import {
  EMPTY_PARAMS,
  MethodSlots,
  Router,
  hasPathParams,
  isBunNativePath,
} from "./router.ts"
import {
  DEFAULT_SECURITY,
  METHOD_OVERRIDE_QUERY_KEYS,
  PrototypePollutionError,
  applyDefaultHeaders,
  assertNoProtoKeys,
  findMethodOverrideHeader,
} from "./security.ts"
import {
  SchemaValidationError,
  type StandardSchemaV1,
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

// ---------------------------------------------------------------------------
// Monomorphic runtime classes (AOT-friendly: every field initialized up front)
// ---------------------------------------------------------------------------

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

class HookPlugins {
  readonly preRoute: readonly HyperPlugin[]
  readonly before: readonly HyperPlugin[]
  readonly after: readonly HyperPlugin[]
  readonly onError: readonly HyperPlugin[]
  readonly hasPreRoute: boolean
  readonly hasBefore: boolean
  readonly hasAfter: boolean
  readonly hasOnError: boolean
  constructor(plugins: readonly HyperPlugin[]) {
    this.preRoute = plugins.filter((p) => p.request?.preRoute !== undefined)
    this.before = plugins.filter((p) => p.request?.before !== undefined)
    this.after = plugins.filter((p) => p.request?.after !== undefined)
    this.onError = plugins.filter((p) => p.request?.onError !== undefined)
    this.hasPreRoute = this.preRoute.length > 0
    this.hasBefore = this.before.length > 0
    this.hasAfter = this.after.length > 0
    this.hasOnError = this.onError.length > 0
  }
}

class LazyRequestExtras {
  url: URL | null = null
  query: unknown = undefined
  hasQuery = false
  headers: unknown = undefined
  hasHeaders = false
  rh: Headers | null = null
  cookies: import("bun").CookieMap | null = null
}

/**
 * Compact 5-field monomorphic per-request handler context.
 * Rarely-accessed lazy fields (`url`, `query`, `headers`, `responseHeaders`,
 * `cookies`) live in a single nullable `_extra` slot so common `:param` /
 * JSON handlers allocate half the memory and initialize only 5 fields.
 */
class RequestContext implements InternalHandlerCtx {
  readonly req: Request
  params: Record<string, string>
  body: unknown
  readonly ctx: AppContext
  _extra: LazyRequestExtras | null = null

  constructor(req: Request, params: Record<string, string>, ctx: AppContext) {
    this.req = req
    this.params = params
    this.body = undefined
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
    const e = this._ensureExtra()
    if (!e.hasQuery) {
      e.query = parseQueryFromRawUrl(this.req.url)
      e.hasQuery = true
    }
    return e.query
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

// ---------------------------------------------------------------------------
// Shared coarse timeout wheel (zero per-request setTimeout for >= 1000ms)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// app()
// ---------------------------------------------------------------------------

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

  // 1. Collect & compile routes ---------------------------------------------
  const allRoutes: Route[] = []
  if (config.routes) {
    for (let i = 0; i < config.routes.length; i++) allRoutes.push(config.routes[i]!)
  }
  if (config.groups) {
    for (let i = 0; i < config.groups.length; i++) {
      const g = config.groups[i]!
      const built: import("./types.ts").RouteGroup =
        g instanceof GroupBuilder ? g._buildGroup() : (g as import("./types.ts").RouteGroup)
      for (let j = 0; j < built.routes.length; j++) allRoutes.push(built.routes[j]!)
    }
  }
  if (config.router) {
    const built = fromPlainRouter(config.router).build()
    for (let j = 0; j < built.routes.length; j++) allRoutes.push(built.routes[j]!)
  }

  const router = new Router<CompiledRoute>()
  const compiledRoutes: CompiledRoute[] = []
  for (let i = 0; i < allRoutes.length; i++) {
    const cr = new CompiledRoute(allRoutes[i]!, security)
    compiledRoutes.push(cr)
    router.add(cr)
  }

  // 2. Boot state (eager sync when no env/decorators/plugins) ---------------
  const plugins: readonly HyperPlugin[] = config.plugins ?? []
  const hooks = new HookPlugins(plugins)
  const decorators = config.decorate ?? []
  const derives = config.derive ?? []
  const hasDerives = derives.length > 0
  const envRequired = config.env?.schema !== undefined
  const blueprint: ContextBlueprint = { decorators, derives }

  let bootedPromise: Promise<BootedState> | null = null
  let bootedError: unknown = null
  let bootedCache: BootedState | null =
    !envRequired && decorators.length === 0 && plugins.length === 0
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

  // Execute a matched CompiledRoute with a warm BootedState.
  // Returns `Response` synchronously on the sync fast path!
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

    // Single-Promise JSON POST/PUT/PATCH fast path (no hooks, no derives, body-only).
    if (
      !hasLifecycleHooks &&
      !hasDerives &&
      cr.hasBodyMethod &&
      cr.paramsSchema === null &&
      cr.querySchema === null &&
      cr.headersSchema === null
    ) {
      const fast = tryDispatchJsonBodyFast(
        cr,
        params,
        req,
        https,
        booted.staticCtx as unknown as AppContext,
        useHeaders,
        hstsEnv,
        bodyLimitBytes,
        rejectProtoKeys,
      )
      if (fast !== null) return fast
    }

    // General sync-first path (handles schemas, body, derives, hooks).
    return dispatchFull(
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

  // Fallback fetch() entry point — also returns synchronously on sync routes!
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
      const r = await hooks.preRoute[i]!.request!.preRoute!({ req })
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

  // Build native Bun.serve({ routes }) map with compiled per-route handlers!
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
  }
  return instance
}

// ---------------------------------------------------------------------------
// Full pipeline (sync-first with async continuation only when needed)
// ---------------------------------------------------------------------------

function dispatchFull(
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
): Response | Promise<Response> {
  // Fast sync path for routes with schemas (e.g. GET /todos/:id with Zod params/query)
  // and zero hooks/derives/body!
  if (!hasDerives && !hooks.hasBefore && !hooks.hasAfter && !hooks.hasOnError && !cr.hasBodyMethod) {
    try {
      const parsedParamsOrP = cr.paramsSchema
        ? parseStandardSync(cr.paramsSchema, params)
        : params
      if (isThenable<Record<string, string>>(parsedParamsOrP)) {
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

      const ictx = new RequestContext(
        req,
        parsedParamsOrP as Record<string, string>,
        booted.staticCtx as unknown as AppContext,
      )

      if (cr.querySchema !== null) {
        const qOrP = parseStandardSync(cr.querySchema, parseQueryFromRawUrl(req.url))
        if (isThenable<unknown>(qOrP)) {
          return finishSyncRouteAsync(
            qOrP,
            cr,
            ictx,
            req,
            https,
            useHeaders,
            hstsEnv,
            "query",
          )
        }
        const extra = ictx._ensureExtra()
        extra.query = qOrP
        extra.hasQuery = true
      }

      if (cr.headersSchema !== null) {
        const headerInput: Record<string, string> = {}
        req.headers.forEach((v, k) => {
          headerInput[k] = v
        })
        const hOrP = parseStandardSync(cr.headersSchema, headerInput)
        if (isThenable<unknown>(hOrP)) {
          return finishSyncRouteAsync(
            hOrP,
            cr,
            ictx,
            req,
            https,
            useHeaders,
            hstsEnv,
            "headers",
          )
        }
        const extra = ictx._ensureExtra()
        extra.headers = hOrP
        extra.hasHeaders = true
      }

      const out = cr.handler(ictx)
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

async function finishSyncRouteAsync(
  pending: PromiseLike<unknown>,
  cr: CompiledRoute,
  ictx: RequestContext,
  req: Request,
  https: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
  stage: "query" | "headers",
): Promise<Response> {
  try {
    const val = await pending
    const extra = ictx._ensureExtra()
    if (stage === "query") {
      extra.query = val
      extra.hasQuery = true
      if (cr.headersSchema !== null) {
        const headerInput: Record<string, string> = {}
        req.headers.forEach((v, k) => {
          headerInput[k] = v
        })
        extra.headers = await parseStandardSync(cr.headersSchema, headerInput)
        extra.hasHeaders = true
      }
    } else {
      extra.headers = val
      extra.hasHeaders = true
    }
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
  const ctx = (
    hasDerives
      ? await applyDeriveSync(booted.blueprint, booted.staticCtx, booted.env, req)
      : booted.staticCtx
  ) as unknown as AppContext

  try {
    if (hooks.hasBefore) {
      for (let i = 0; i < hooks.before.length; i++) {
        const r = hooks.before[i]!.request!.before!({ req, ctx, route: cr.route })
        if (isThenable(r)) await r
      }
    }

    const resPromiseOrSync = runPipelineBody(
      cr,
      params,
      req,
      ctx,
      bodyLimitBytes,
      rejectProtoKeys,
      useHeaders,
    )
    const res = isThenable<Response>(resPromiseOrSync)
      ? cr.timeoutMs > 0
        ? await withTimeout(resPromiseOrSync, cr.timeoutMs)
        : await resPromiseOrSync
      : resPromiseOrSync

    if (hooks.hasAfter) {
      for (let i = 0; i < hooks.after.length; i++) {
        const r = hooks.after[i]!.request!.after!({ req, ctx, res, route: cr.route })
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
        const r = hooks.onError[i]!.request!.onError!({ req, ctx, error: e, route: cr.route })
        if (isThenable(r)) await r
      }
    }
    return handleErrorSync(e, https, useHeaders, hstsEnv)
  }
}

/**
 * Single-Promise JSON POST/PUT/PATCH fast path.
 * Replaces 8 nested async/await frames + per-request timeout registration
 * with a single `req.text().then(...)` continuation while preserving exact
 * 413 byte-limit, 400 invalid_json, SIMD proto-pollution guard, and
 * Standard Schema body validation semantics.
 */
function tryDispatchJsonBodyFast(
  cr: CompiledRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  staticCtx: AppContext,
  useHeaders: boolean,
  hstsEnv: string | false,
  bodyLimitBytes: number,
  rejectProtoKeys: boolean,
): Response | Promise<Response> | null {
  const reqHeaders = req.headers
  const ct = reqHeaders.get("content-type")
  if (ct === null || ct.indexOf("json") === -1) return null

  const clHeader = reqHeaders.get("content-length")
  if (clHeader !== null) {
    const cl = Number.parseInt(clHeader, 10)
    if (Number.isFinite(cl) && cl > bodyLimitBytes) {
      return handleErrorSync(bodyTooLargeError(cl, bodyLimitBytes), https, useHeaders, hstsEnv)
    }
  }

  return req.text().then(
    (rawText) => {
      try {
        if (rawText.length === 0) {
          return finishJsonBodySync(
            cr,
            params,
            req,
            https,
            staticCtx,
            undefined,
            useHeaders,
            hstsEnv,
          )
        }
        // Fast UTF-8 byte-length upper bound: ASCII/<=3-byte strings fit in `length * 3`.
        if (rawText.length * 3 > bodyLimitBytes) {
          const bytes = Buffer.byteLength(rawText, "utf8")
          if (bytes > bodyLimitBytes) {
            return handleErrorSync(
              bodyTooLargeError(bytes, bodyLimitBytes),
              https,
              useHeaders,
              hstsEnv,
            )
          }
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(rawText)
        } catch (err) {
          return handleErrorSync(invalidJsonError(err), https, useHeaders, hstsEnv)
        }
        if (
          rejectProtoKeys &&
          (rawText.indexOf("__proto__") !== -1 ||
            rawText.indexOf("constructor") !== -1 ||
            rawText.indexOf("prototype") !== -1 ||
            rawText.indexOf("\\u") !== -1)
        ) {
          assertNoProtoKeys(parsed)
        }
        return finishJsonBodySync(cr, params, req, https, staticCtx, parsed, useHeaders, hstsEnv)
      } catch (e) {
        return handleErrorSync(e, https, useHeaders, hstsEnv)
      }
    },
    (e) => handleErrorSync(e, https, useHeaders, hstsEnv),
  )
}

function finishJsonBodySync(
  cr: CompiledRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  staticCtx: AppContext,
  parsed: unknown,
  useHeaders: boolean,
  hstsEnv: string | false,
): Response | Promise<Response> {
  const ictx = new RequestContext(req, params, staticCtx)
  if (cr.bodySchema !== null) {
    const validated = parseStandardSync(cr.bodySchema, parsed)
    if (isThenable<unknown>(validated)) {
      return Promise.resolve(validated).then(
        (v) => {
          ictx.body = v
          return runHandlerAfterBody(cr, ictx, https, useHeaders, hstsEnv)
        },
        (e) => handleErrorSync(e, https, useHeaders, hstsEnv),
      )
    }
    ictx.body = validated
  } else {
    ictx.body = parsed
  }
  return runHandlerAfterBody(cr, ictx, https, useHeaders, hstsEnv)
}

function runHandlerAfterBody(
  cr: CompiledRoute,
  ictx: RequestContext,
  https: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
): Response | Promise<Response> {
  try {
    const out = cr.handler(ictx)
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
    const extra = ictx._ensureExtra()
    extra.query = await parseStandardSync(cr.querySchema, parseQueryFromRawUrl(req.url))
    extra.hasQuery = true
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

// ---------------------------------------------------------------------------
// Native Bun.serve({ routes }) compilation
// ---------------------------------------------------------------------------

type BunRequestWithParams = Request & { readonly params?: Record<string, string> }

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
  const byPath = new Map<string, CompiledRoute[]>()
  for (let i = 0; i < compiledRoutes.length; i++) {
    const cr = compiledRoutes[i]!
    const list = byPath.get(cr.path)
    if (list !== undefined) list.push(cr)
    else byPath.set(cr.path, [cr])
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
    // Fast path 1: warm boot, no hooks/derives/env, no schemas/body
    if (warmBooted !== null && !hasLifecycleHooks && !hasDerives && !envRequired && !cr.hasAnyInput) {
      const staticCtx = warmBooted.staticCtx as unknown as AppContext
      const fn = cr.handler
      const zeroArgFn = fn as unknown as () => HandlerReturn | Promise<HandlerReturn>
      const routeOverrides = cr.routeOverrides
      const mayMutateHeaders = cr.hasMiddleware
      const timeoutMs = cr.timeoutMs

      // Fast path 1a: MINIMAL_SECURITY + zero-arg (0 req FFI reads, 0 allocs!)
      if (!rejectMethodOverride && !useHeaders && hstsEnv === false && cr.zeroArg) {
        return (): Response | Promise<Response> => {
          try {
            const out = zeroArgFn()
            if (typeof out === "string") return new Response(out)
            if (out instanceof Response) return out
            if (isThenable<HandlerReturn>(out)) {
              const p = timeoutMs > 0 ? withTimeout(out, timeoutMs) : Promise.resolve(out)
              return p.then(
                (v) => coerce(v, false),
                (e) => handleErrorSync(e, false, false, false),
              )
            }
            return coerce(out, false)
          } catch (e) {
            return handleErrorSync(e, false, false, false)
          }
        }
      }

      // Fast path 1b: MINIMAL_SECURITY + 1-arg / parameterized
      if (!rejectMethodOverride && !useHeaders && hstsEnv === false) {
        return (req: Request): Response | Promise<Response> => {
          try {
            const params = isParameterized
              ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS)
              : EMPTY_PARAMS
            const out = fn(new RequestContext(req, params, staticCtx))
            if (typeof out === "string") return new Response(out)
            if (out instanceof Response) return out
            if (isThenable<HandlerReturn>(out)) {
              const p = timeoutMs > 0 ? withTimeout(out, timeoutMs) : Promise.resolve(out)
              return p.then(
                (v) => coerce(v, false),
                (e) => handleErrorSync(e, false, false, false),
              )
            }
            return coerce(out, false)
          } catch (e) {
            return handleErrorSync(e, false, false, false)
          }
        }
      }

      // Fast path 1c: Secure-by-default single closure (zero nested dispatch hops!)
      const isZeroArg = cr.zeroArg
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
        } catch (e) {
          return handleErrorSync(e, https, useHeaders, hstsEnv)
        }
      }
    }

    // Fast path 2: warm boot, single-Promise JSON POST/PUT/PATCH
    if (
      warmBooted !== null &&
      !hasLifecycleHooks &&
      !hasDerives &&
      !envRequired &&
      cr.hasBodyMethod &&
      cr.paramsSchema === null &&
      cr.querySchema === null &&
      cr.headersSchema === null
    ) {
      const staticCtx = warmBooted.staticCtx as unknown as AppContext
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
        const fast = tryDispatchJsonBodyFast(
          cr,
          params,
          req,
          https,
          staticCtx,
          useHeaders,
          hstsEnv,
          bodyLimitBytes,
          rejectProtoKeys,
        )
        if (fast !== null) return fast
        return dispatchWithEnv(cr, params, req, https, warmBooted)
      }
    }

    // General single-verb compiled path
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

  for (const [path, list] of byPath) {
    if (!isBunNativePath(path)) {
      continue
    }

    const allStatic =
      !hooks.hasPreRoute && list.length > 0 && list.every((cr) => cr.isStatic)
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
          const r = await hooks.preRoute[i]!.request!.preRoute!({ req })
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

    // Mount every verb directly onto Bun's native per-method route map.
    // Explicit HEAD routes take precedence over implicit GET->HEAD aliasing.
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

// ---------------------------------------------------------------------------
// Finalization, error mapping & fast URL/query helpers
// ---------------------------------------------------------------------------

function finalizeFast(
  res: Response,
  https: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
  routeOverrides: Record<string, string> | null,
  mayMutateHeaders: boolean,
): Response {
  if (!useHeaders) return res

  // Fast path: 1 pointer comparison (`res === lastPrebakedResponse`), 0 FFI calls!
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
  // Only read process.env.NODE_ENV when the request is actually HTTPS!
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
  if (qIdx >= 0) {
    for (let i = 0; i < METHOD_OVERRIDE_QUERY_KEYS.length; i++) {
      const q = METHOD_OVERRIDE_QUERY_KEYS[i]!
      if (urlHasQueryKey(rawUrl, qIdx, q)) return q
    }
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
  const schemeEnd = url.indexOf("://")
  if (schemeEnd < 0) return "/"
  const pathStart = url.indexOf("/", schemeEnd + 3)
  if (pathStart < 0) return "/"
  const hIdx = url.indexOf("#", pathStart)
  const end = qIdx < 0 ? hIdx : hIdx < 0 ? qIdx : qIdx < hIdx ? qIdx : hIdx
  return end < 0 ? url.slice(pathStart) : url.slice(pathStart, end)
}

/**
 * Fast ASCII query string parser (empirically >2x faster than URLSearchParams
 * on Bun 1.5). Automatically falls back to URLSearchParams when `%` or `+`
 * encoding is present.
 */
function parseQueryFromRawUrl(rawUrl: string): Record<string, string> {
  const out: Record<string, string> = {}
  const qStart = rawUrl.indexOf("?")
  if (qStart < 0) return out
  const hash = rawUrl.indexOf("#", qStart)
  const qEnd = hash < 0 ? rawUrl.length : hash
  if (qStart + 1 >= qEnd) return out

  const qs = rawUrl.slice(qStart + 1, qEnd)
  if (qs.indexOf("%") !== -1 || qs.indexOf("+") !== -1) {
    const sp = new URLSearchParams(qs)
    sp.forEach((v, k) => {
      out[k] = v
    })
    return out
  }

  let i = 0
  const len = qs.length
  while (i < len) {
    let amp = qs.indexOf("&", i)
    if (amp < 0) amp = len
    const eq = qs.indexOf("=", i)
    if (eq >= 0 && eq < amp) {
      out[qs.slice(i, eq)] = qs.slice(eq + 1, amp)
    } else if (amp > i) {
      out[qs.slice(i, amp)] = ""
    }
    i = amp + 1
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
      (i + keyLen === segEnd || url.charCodeAt(i + keyLen) === 61 /* '=' */)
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
