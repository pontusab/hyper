/**
 * Shared runtime state classes, full async pipeline dispatch, finalization,
 * and error mapping shared between `app.ts` and `bun-routes.ts`.
 */

import { RequestContext } from "./context.ts"
import { type ContextBlueprint, applyDeriveSync } from "./decorate.ts"
import { HyperError, asHyperError } from "./error.ts"
import type { ErrorFormatter } from "./problem.ts"
import { clientIp, setClientIp } from "./client-ip.ts"
import { limitBody, parseBodyAuto, payloadTooLarge } from "./request.ts"
import { coerce, consumePrebakedFlag, errorResponse } from "./response.ts"
import {
  PrototypePollutionError,
  applyDefaultHeaders,
  findMethodOverrideHeader,
} from "./security.ts"
import {
  SchemaValidationError,
  issuePath,
  type StandardSchemaV1,
  isThenable,
  parseQuery,
  parseStandardSync,
} from "./standard-schema.ts"
import { withTimeout } from "./timeout.ts"
import type {
  AppContext,
  HandlerReturn,
  HttpMethod,
  HyperPlugin,
  Route,
  RouteHandler,
  SecurityDefaults,
} from "./types.ts"
import { parseQueryFromRawUrl, urlHasQueryKey } from "./url.ts"

export class BootedState {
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
type OnNotFoundHookFn = NonNullable<NonNullable<HyperPlugin["request"]>["onNotFound"]>
type OnErrorHookFn = NonNullable<NonNullable<HyperPlugin["request"]>["onError"]>
type OnResponseHookFn = NonNullable<NonNullable<HyperPlugin["request"]>["onResponse"]>

export class HookPlugins {
  readonly preRoute: readonly PreRouteHookFn[]
  readonly before: readonly BeforeHookFn[]
  readonly after: readonly AfterHookFn[]
  readonly onNotFound: readonly OnNotFoundHookFn[]
  readonly onError: readonly OnErrorHookFn[]
  readonly onResponse: readonly OnResponseHookFn[]
  readonly hasPreRoute: boolean
  readonly hasBefore: boolean
  readonly hasAfter: boolean
  readonly hasOnNotFound: boolean
  readonly hasOnError: boolean
  readonly hasOnResponse: boolean
  /** A plugin already reports unhandled errors, so core shouldn't print them too. */
  readonly reportsErrors: boolean
  constructor(plugins: readonly HyperPlugin[]) {
    const preRoute: PreRouteHookFn[] = []
    const before: BeforeHookFn[] = []
    const after: AfterHookFn[] = []
    const onNotFound: OnNotFoundHookFn[] = []
    const onError: OnErrorHookFn[] = []
    const onResponse: OnResponseHookFn[] = []
    let reportsErrors = false
    for (let i = 0; i < plugins.length; i++) {
      if (plugins[i]!.reportsErrors === true) reportsErrors = true
      const r = plugins[i]!.request
      if (r === undefined) continue
      if (r.preRoute !== undefined) preRoute.push(r.preRoute)
      if (r.before !== undefined) before.push(r.before)
      if (r.after !== undefined) after.push(r.after)
      if (r.onNotFound !== undefined) onNotFound.push(r.onNotFound)
      if (r.onError !== undefined) onError.push(r.onError)
      if (r.onResponse !== undefined) onResponse.push(r.onResponse)
    }
    this.preRoute = preRoute
    this.before = before
    this.after = after
    this.onNotFound = onNotFound
    this.onError = onError
    this.onResponse = onResponse
    this.hasPreRoute = preRoute.length > 0
    this.hasBefore = before.length > 0
    this.hasAfter = after.length > 0
    this.hasOnNotFound = onNotFound.length > 0
    this.hasOnError = onError.length > 0
    this.hasOnResponse = onResponse.length > 0
    this.reportsErrors = reportsErrors
  }
}

export function hasBody(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS"
}

/**
 * Per-route precomputed dispatch metadata — computed once at `app()` time
 * so the hot path never re-inspects route metadata, security config, or schemas.
 */
export class CompiledRoute {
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
  readonly timeoutMs: number
  readonly bodyLimitBytes: number
  /** The handler reads `req.body` itself. */
  readonly rawBody: boolean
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
    const metaTimeout = route.meta.timeoutMs
    this.timeoutMs = typeof metaTimeout === "number" ? metaTimeout : security.requestTimeoutMs
    this.bodyLimitBytes = route.meta.bodyLimitBytes ?? security.bodyLimitBytes
    this.rawBody = route.meta.rawBody === true
    if (this.rawBody && this.bodySchema !== null) {
      throw new Error(
        `hyper: ${route.method} ${route.path} has both \`rawBody\` and a body schema. ` +
          "Why: a raw body isn't parsed, so nothing would check it. Fix: remove one of them.",
      )
    }
    this.routeOverrides = route.meta.headers ?? null
  }
}

export async function dispatchFullAsync(
  cr: CompiledRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  booted: BootedState,
  hooks: HookPlugins,
  hasDerives: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
  rejectProtoKeys: boolean,
  maxJsonDepth: number,
  formatError?: ErrorFormatter,
): Promise<Response> {
  // Hooks, middleware, and the handler share this object, so it must belong to this request.
  let ctx: AppContext | undefined

  try {
    if (hasDerives) {
      const derived = applyDeriveSync(booted.blueprint, booted.staticCtx, booted.env, req)
      ctx = (isThenable(derived) ? await derived : derived) as unknown as AppContext
    } else {
      ctx = { ...booted.staticCtx } as unknown as AppContext
    }
    if (hooks.hasBefore) {
      for (let i = 0; i < hooks.before.length; i++) {
        const r = hooks.before[i]!({ req, ctx, route: cr.route })
        if (isThenable(r)) await r
      }
    }

    let res: Response
    if (!cr.hasAnyInput) {
      const out = cr.handler(ownedContext(req, params, ctx))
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
        rejectProtoKeys,
        maxJsonDepth,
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
      // Still unset when it was `derive()` that failed.
      ctx ??= { ...booted.staticCtx } as unknown as AppContext
      for (let i = 0; i < hooks.onError.length; i++) {
        try {
          const r = hooks.onError[i]!({ req, ctx, error: e, route: cr.route })
          if (isThenable(r)) await r
        } catch (hookError) {
          console.error("hyper: onError hook failed", hookError)
        }
      }
    }
    return handleErrorSync(e, https, useHeaders, hstsEnv, hooks.reportsErrors, formatError, req)
  }
}

/** A `RequestContext` whose `ctx` was already created for this request. */
function ownedContext(
  req: Request,
  params: Record<string, string>,
  ctx: AppContext,
): RequestContext {
  const ictx = new RequestContext(req, params, ctx)
  ictx._ctx = ctx
  return ictx
}

/** A declared length is enforced by HTTP itself. A chunked body is counted as it's read. */
function withBodyLimit(req: Request, maxBytes: number): Request {
  const declared = req.headers.get("content-length")
  if (declared !== null) {
    if (Number(declared) > maxBytes) throw payloadTooLarge(Number(declared), maxBytes)
    return req
  }
  if (req.body === null) return req
  const limited = new Request(req, { body: limitBody(req.body, maxBytes) })
  const ip = clientIp(req)
  if (ip !== null) setClientIp(limited, ip)
  return limited
}

async function runPipelineBody(
  cr: CompiledRoute,
  params: Record<string, string>,
  req: Request,
  ctx: AppContext,
  rejectProtoKeys: boolean,
  maxJsonDepth: number,
  useHeaders: boolean,
): Promise<Response> {
  const parsedParams =
    cr.paramsSchema !== null
      ? ((await parseStandardSync(cr.paramsSchema, params)) as Record<string, string>)
      : params

  const ictx = ownedContext(
    cr.rawBody ? withBodyLimit(req, cr.bodyLimitBytes) : req,
    parsedParams,
    ctx,
  )

  if (cr.querySchema !== null) {
    ictx._query = await parseQuery(cr.querySchema["~standard"], parseQueryFromRawUrl(req.url))
  }

  if (cr.hasBodyMethod && !cr.rawBody) {
    const raw = await parseBodyAuto(req, {
      maxBytes: cr.bodyLimitBytes,
      rejectProtoKeys,
      maxJsonDepth,
    })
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

export function invalidJsonError(err: unknown): HyperError {
  return new HyperError({
    status: 400,
    code: "invalid_json",
    message: "Request body is not valid JSON.",
    why: err instanceof Error ? err.message : String(err),
    fix: "Ensure the payload is well-formed JSON and the Content-Type header matches.",
  })
}

export function finalizeFast(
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

export function finalizeSlow(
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

/** What reading a body throws once it passes Bun's `maxRequestBodySize`. */
const BUN_BODY_LIMIT = "Request body exceeded maxRequestBodySize"

function formatHyperError(
  err: HyperError,
  formatError: ErrorFormatter | undefined,
  req: Request | undefined,
): Response {
  if (formatError === undefined) return errorResponse(err)
  try {
    return formatError(err, req)
  } catch (fmtErr) {
    console.error("hyper: formatError failed", fmtErr)
    return errorResponse(asHyperError(fmtErr))
  }
}

export function handleErrorSync(
  e: unknown,
  https: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
  alreadyReported = false,
  formatError?: ErrorFormatter,
  req?: Request,
): Response {
  let err: HyperError
  if (e instanceof HyperError) {
    err = e
  } else if (e instanceof SchemaValidationError) {
    err = schemaToHyperError(e)
  } else if (e instanceof PrototypePollutionError) {
    err = new HyperError({
      status: 400,
      code: "prototype_pollution_rejected",
      message: e.message,
      why: "Request JSON contained a forbidden prototype-chain key (__proto__, constructor, or prototype).",
      fix: "Remove forbidden keys from the JSON payload.",
    })
  } else if (e instanceof Error && e.message === BUN_BODY_LIMIT) {
    err = new HyperError({
      status: 413,
      code: "body_too_large",
      message: "Request body exceeds the server's limit.",
      fix: "Send a smaller payload, or raise `bodyLimitBytes`.",
    })
  } else {
    err = asHyperError(e)
    // The client only sees a generic 500, so this is the one place the cause shows up.
    if (!alreadyReported) console.error("hyper: unhandled error", e)
  }
  return finalizeFast(
    formatHyperError(err, formatError, req),
    https,
    useHeaders,
    hstsEnv,
    null,
    formatError !== undefined,
  )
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
        path: issuePath(i),
        message: i.message,
      })),
    },
  })
}

export function checkMethodOverride(req: Request, rawUrl: string, qIdx: number): string | null {
  const badHeader = findMethodOverrideHeader(req.headers)
  if (badHeader !== null) return badHeader
  if (qIdx >= 0 && urlHasQueryKey(rawUrl, qIdx, "_method")) {
    return "_method"
  }
  return null
}

export function methodOverrideRejected(
  which: string,
  formatError?: ErrorFormatter,
  req?: Request,
): Response {
  if (formatError !== undefined) {
    return formatHyperError(
      new HyperError({
        status: 400,
        code: "method_override_rejected",
        message: `Hyper refuses to honor method override via '${which}'.`,
        why: "Method overrides are a CSRF/verb-smuggling vector and are disabled by default.",
        fix: "Call the endpoint with the real HTTP verb. If you really need overrides, set `app({ security: { rejectMethodOverride: false } })`.",
      }),
      formatError,
      req,
    )
  }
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

/** Runs `onResponse` hooks. A failing hook is logged, and the response still goes out. */
export function applyOnResponse(
  hooks: HookPlugins,
  req: Request,
  out: Response | Promise<Response>,
): Response | Promise<Response> {
  if (isThenable<Response>(out)) return out.then((res) => applyOnResponse(hooks, req, res))
  const failed = (e: unknown): void => console.error("hyper: onResponse hook failed", e)
  let pending: Promise<void> | null = null
  for (const hook of hooks.onResponse) {
    const run = (): void | Promise<void> => hook({ req, res: out })
    try {
      if (pending !== null) pending = pending.then(run).catch(failed)
      else {
        const r = run()
        if (isThenable<void>(r)) pending = r.catch(failed)
      }
    } catch (e) {
      failed(e)
    }
  }
  return pending === null ? out : pending.then(() => out)
}

/** The path exists, but not for this method. `OPTIONS` asks for exactly that list. */
export function methodNotAllowedResponse(
  method: string,
  pathname: string,
  allow: string,
  formatError?: ErrorFormatter,
  req?: Request,
): Response {
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: { allow } })
  if (formatError !== undefined) {
    const res = formatHyperError(
      new HyperError({
        status: 405,
        code: "method_not_allowed",
        message: `${method} is not supported for ${pathname}. Allowed: ${allow}.`,
      }),
      formatError,
      req,
    )
    if (!res.headers.has("allow")) res.headers.set("allow", allow)
    return res
  }
  return new Response(
    JSON.stringify({
      error: {
        status: 405,
        code: "method_not_allowed",
        message: `${method} is not supported for ${pathname}. Allowed: ${allow}.`,
      },
    }),
    { status: 405, headers: { "content-type": "application/json; charset=utf-8", allow } },
  )
}

export function notFoundRouteResponse(
  method: string,
  pathname: string,
  formatError?: ErrorFormatter,
  req?: Request,
): Response {
  if (formatError !== undefined) {
    return formatHyperError(
      new HyperError({
        status: 404,
        code: "not_found",
        message: `No route for ${method} ${pathname}`,
      }),
      formatError,
      req,
    )
  }
  return new Response(
    JSON.stringify({
      error: { status: 404, message: `No route for ${method} ${pathname}` },
    }),
    { status: 404, headers: { "content-type": "application/json; charset=utf-8" } },
  )
}
