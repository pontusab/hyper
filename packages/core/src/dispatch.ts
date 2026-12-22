/**
 * Shared runtime state classes, full async pipeline dispatch, finalization,
 * and error mapping shared between `app.ts` and `bun-routes.ts`.
 */

import { RequestContext } from "./context.ts"
import { type ContextBlueprint, applyDeriveSync } from "./decorate.ts"
import { HyperError, asHyperError } from "./error.ts"
import { parseBodyAuto } from "./request.ts"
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
type OnErrorHookFn = NonNullable<NonNullable<HyperPlugin["request"]>["onError"]>

export class HookPlugins {
  readonly preRoute: readonly PreRouteHookFn[]
  readonly before: readonly BeforeHookFn[]
  readonly after: readonly AfterHookFn[]
  readonly onError: readonly OnErrorHookFn[]
  readonly hasPreRoute: boolean
  readonly hasBefore: boolean
  readonly hasAfter: boolean
  readonly hasOnError: boolean
  /** A plugin already reports unhandled errors, so core shouldn't print them too. */
  readonly reportsErrors: boolean
  constructor(plugins: readonly HyperPlugin[]) {
    const preRoute: PreRouteHookFn[] = []
    const before: BeforeHookFn[] = []
    const after: AfterHookFn[] = []
    const onError: OnErrorHookFn[] = []
    let reportsErrors = false
    for (let i = 0; i < plugins.length; i++) {
      if (plugins[i]!.reportsErrors === true) reportsErrors = true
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
  bodyLimitBytes: number,
  rejectProtoKeys: boolean,
): Promise<Response> {
  // Hooks, middleware, and the handler share this object, so it must belong to this request.
  const ctx = (hasDerives
    ? await applyDeriveSync(booted.blueprint, booted.staticCtx, booted.env, req)
    : { ...booted.staticCtx }) as unknown as AppContext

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
        : cr.handler(ownedContext(req, params, ctx))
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
    return handleErrorSync(e, https, useHeaders, hstsEnv, hooks.reportsErrors)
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

  const ictx = ownedContext(req, parsedParams, ctx)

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

export function bodyTooLargeError(actual: number, limit: number): HyperError {
  return new HyperError({
    status: 413,
    code: "body_too_large",
    message: `Request body exceeds the ${limit}-byte limit (got ${actual} bytes).`,
    why: "Hyper caps request bodies by default to prevent memory-exhaustion DoS.",
    fix: "Send a smaller payload, or raise the limit via `app({ security: { bodyLimitBytes } })`.",
  })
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

export function handleErrorSync(
  e: unknown,
  https: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
  alreadyReported = false,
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
  } else {
    err = asHyperError(e)
    // The client only sees a generic 500, so this is the one place the cause shows up.
    if (!alreadyReported) console.error("hyper: unhandled error", e)
  }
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

export function methodOverrideRejected(which: string): Response {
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

export function notFoundRouteResponse(method: string, pathname: string): Response {
  return new Response(
    JSON.stringify({
      error: { status: 404, message: `No route for ${method} ${pathname}` },
    }),
    { status: 404, headers: { "content-type": "application/json; charset=utf-8" } },
  )
}
