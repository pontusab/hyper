/**
 * Native `Bun.serve({ routes })` compilation with specialized flat closures
 * optimized for Bun 1.5 JIT and `bun compile` AOT.
 */

import { currentIpServer, trackServer } from "./client-ip.ts"
import { QUERY_UNSET, RequestContext } from "./context.ts"
import {
  type BootedState,
  type CompiledRoute,
  type HookPlugins,
  applyOnResponse,
  checkMethodOverride,
  finalizeFast,
  finalizeSlow,
  handleErrorSync,
  invalidJsonError,
  methodOverrideRejected,
} from "./dispatch.ts"
import {
  INIT_JSON_200,
  INIT_NO_CONTENT_204,
  INIT_NO_CONTENT_204_MINIMAL,
  INIT_TEXT_200,
  coerce,
  consumePrebakedFlag,
} from "./response.ts"
import type { ErrorFormatter } from "./problem.ts"
import { isJsonType, payloadTooLarge } from "./request.ts"
import {
  EMPTY_PARAMS,
  MethodSlots,
  hasPathParams,
  isBunNativePath,
  shadowedPaths,
} from "./router.ts"
import {
  applyDefaultHeaders,
  assertJsonDepth,
  assertNoProtoKeys,
  findMethodOverrideHeader,
} from "./security.ts"
import {
  SchemaValidationError,
  type StandardSchemaV1Props,
  type StandardSchemaV1Result,
  isThenable,
  parseQuery,
} from "./standard-schema.ts"
import { settle, withTimeout } from "./timeout.ts"
import type {
  AppContext,
  BunRouteHandler,
  BunRoutes,
  HandlerReturn,
  RouteHandler,
} from "./types.ts"
import { isHttpsUrl, parseQueryFromRawUrl, urlHasQueryKey } from "./url.ts"
import { WS_ROUTE_META_KEY, bindUpgradeServer } from "./ws.ts"

type BunRequestWithParams = Request & { readonly params?: Record<string, string> }

type DispatchWithEnvFn = (
  cr: CompiledRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  booted: BootedState,
) => Response | Promise<Response>

const ASYNC_ITER: typeof Symbol.asyncIterator = Symbol.asyncIterator
const OBJECT_PROTO: object = Object.prototype
const ASYNC_VALIDATION: unique symbol = Symbol("async")

/**
 * True when `out` is a plain object literal with no async/streaming duck-type
 * properties — lets fast paths call `Response.json(out)` directly without
 * entering `coerce()` or `isThenable()`.
 */
function isPlainJsonObject(out: object): boolean {
  if (Object.getPrototypeOf(out) !== OBJECT_PROTO) return false
  const o = out as { then?: unknown; stream?: unknown; [ASYNC_ITER]?: unknown }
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
    return settle(
      out,
      timeoutMs,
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
    return settle(
      out,
      timeoutMs,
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

/** Concrete path bucket so Bun AOT keeps `CompiledRoute` element types monomorphic. */
class PathGroup {
  readonly path: string
  readonly routes: CompiledRoute[]
  constructor(path: string, first: CompiledRoute) {
    this.path = path
    this.routes = [first]
  }
}

function validateSyncOrAsync(
  std: StandardSchemaV1Props<unknown, unknown>,
  input: unknown,
): unknown {
  const r = std.validate(input)
  if (isThenable<StandardSchemaV1Result<unknown>>(r)) return ASYNC_VALIDATION
  if (r.issues && r.issues.length > 0) throw new SchemaValidationError(r.issues)
  return (r as { value: unknown }).value
}

function validateQuery(
  std: StandardSchemaV1Props<unknown, unknown>,
  query: Record<string, string | string[]>,
): unknown {
  const r = parseQuery(std, query)
  if (!isThenable(r)) return r
  // Validated again on the async path, which is where a failure gets reported.
  Promise.resolve(r).catch(() => {})
  return ASYNC_VALIDATION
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
    return settle(
      out,
      timeoutMs,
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

/** Flat top-level closure for minimal-security Bun native routes (no outer scope Box). */
function compileMinimalHandler(
  fn: RouteHandler,
  staticCtx: AppContext,
  timeoutMs: number,
  isParameterized: boolean,
): BunRouteHandler {
  if (isParameterized) {
    return (req: Request, server?: unknown): Response | Promise<Response> => {
      if (server !== currentIpServer && server !== undefined) trackServer(server)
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
  return (req: Request, server?: unknown): Response | Promise<Response> => {
    if (server !== currentIpServer && server !== undefined) trackServer(server)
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
  dispatchWithEnv: DispatchWithEnvFn,
): BunRouteHandler {
  const checkUrl = rejectMethodOverride || hstsEnv !== false
  return (req: Request, server?: unknown): Response | Promise<Response> => {
    if (server !== currentIpServer && server !== undefined) trackServer(server)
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
        const v = validateQuery(queryStandard, parseQueryFromRawUrl(rawUrl))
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
  maxJsonDepth: number,
  isParameterized: boolean,
  useHeaders: boolean,
  rejectMethodOverride: boolean,
  hstsEnv: string | false,
  routeOverrides: Record<string, string> | null,
  mayMutateHeaders: boolean,
  warmBooted: BootedState,
  dispatchWithEnv: DispatchWithEnvFn,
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
    return (req: Request, server?: unknown): Response | Promise<Response> => {
      if (server !== currentIpServer && server !== undefined) trackServer(server)
      const h = req.headers
      const ct = h.get("content-type")
      const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
      if (clHeader === null) return dispatchWithEnv(cr, EMPTY_PARAMS, req, false, warmBooted)
      const cl = +clHeader
      if (cl > bodyLimitBytes) {
        return handleErrorSync(payloadTooLarge(cl, bodyLimitBytes), false, false, false)
      }
      if (!(cl > 0)) return dispatchWithEnv(cr, EMPTY_PARAMS, req, false, warmBooted)
      return req.json().then((parsed: unknown): Response | Promise<Response> => {
        try {
          if (maxJsonDepth > 0 && cl > maxJsonDepth * 2) assertJsonDepth(parsed, maxJsonDepth)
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

  if (
    useHeaders &&
    routeOverrides === null &&
    paramsStandard === null &&
    queryStandard === null &&
    bodyStandard === null &&
    !isParameterized
  ) {
    return (req: Request, server?: unknown): Response | Promise<Response> => {
      if (server !== currentIpServer && server !== undefined) trackServer(server)
      const h = req.headers
      let https = false
      if (checkUrl) {
        const rawUrl = req.url
        https = hstsEnv !== false && isHttpsUrl(rawUrl)
        if (rejectMethodOverride) {
          const qIdx = rawUrl.indexOf("?")
          const badHeader = findMethodOverrideHeader(h)
          const bad =
            badHeader !== null
              ? badHeader
              : qIdx >= 0 && urlHasQueryKey(rawUrl, qIdx, "_method")
                ? "_method"
                : null
          if (bad !== null) {
            return finalizeSlow(methodOverrideRejected(bad), https, true, hstsEnv, null)
          }
        }
      }
      const ct = h.get("content-type")
      const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
      if (clHeader === null) return dispatchWithEnv(cr, EMPTY_PARAMS, req, https, warmBooted)
      const cl = +clHeader
      if (cl > bodyLimitBytes) {
        return handleErrorSync(payloadTooLarge(cl, bodyLimitBytes), https, true, hstsEnv)
      }
      if (!(cl > 0)) return dispatchWithEnv(cr, EMPTY_PARAMS, req, https, warmBooted)
      return req.json().then(
        (parsed: unknown): Response | Promise<Response> => {
          try {
            if (maxJsonDepth > 0 && cl > maxJsonDepth * 2) assertJsonDepth(parsed, maxJsonDepth)
            if (rejectProtoKeys) assertNoProtoKeys(parsed)
            const out = handlerFn(new RequestContext(req, EMPTY_PARAMS, staticCtx, parsed))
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
        },
        https ? onInvalidJsonHttps : onInvalidJsonHttp,
      )
    }
  }

  return (req: Request, server?: unknown): Response | Promise<Response> => {
    if (server !== currentIpServer && server !== undefined) trackServer(server)
    let https = false
    const h = req.headers
    const rawUrl = checkUrl || queryStandard !== null ? req.url : ""
    let qIdx = -2
    if (checkUrl) {
      https = hstsEnv !== false && isHttpsUrl(rawUrl)
      if (rejectMethodOverride) {
        qIdx = rawUrl.indexOf("?")
        const badHeader = findMethodOverrideHeader(h)
        const bad =
          badHeader !== null
            ? badHeader
            : qIdx >= 0 && urlHasQueryKey(rawUrl, qIdx, "_method")
              ? "_method"
              : null
        if (bad !== null) {
          return finalizeSlow(methodOverrideRejected(bad), https, useHeaders, hstsEnv, null)
        }
      }
    }
    const rawParams = isParameterized
      ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS)
      : EMPTY_PARAMS
    const ct = h.get("content-type")
    const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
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
          const v = validateQuery(
            queryStandard,
            qIdx !== -2 ? parseQueryFromRawUrl(rawUrl, qIdx) : parseQueryFromRawUrl(rawUrl),
          )
          if (v === ASYNC_VALIDATION) return dispatchWithEnv(cr, rawParams, req, https, warmBooted)
          validatedQuery = v
        }
      } catch (e) {
        return handleErrorSync(e, https, useHeaders, hstsEnv)
      }
    }

    if (cl > bodyLimitBytes) {
      return handleErrorSync(payloadTooLarge(cl, bodyLimitBytes), https, useHeaders, hstsEnv)
    }

    return req.json().then(
      (parsed: unknown): Response | Promise<Response> => {
        try {
          if (maxJsonDepth > 0 && cl > maxJsonDepth * 2) assertJsonDepth(parsed, maxJsonDepth)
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

/** Flat top-level closure for secure-by-default Bun native routes. */
function compileSecureHandler(
  fn: RouteHandler,
  staticCtx: AppContext,
  timeoutMs: number,
  hstsEnv: string | false,
  mayMutateHeaders: boolean,
  isParameterized: boolean,
): BunRouteHandler {
  if (isParameterized) {
    return (req: Request, server?: unknown): Response | Promise<Response> => {
      if (server !== currentIpServer && server !== undefined) trackServer(server)
      const rawUrl = req.url
      const https = hstsEnv !== false && isHttpsUrl(rawUrl)
      const qIdx = rawUrl.indexOf("?")
      const bad = checkMethodOverride(req, rawUrl, qIdx)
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
  return (req: Request, server?: unknown): Response | Promise<Response> => {
    if (server !== currentIpServer && server !== undefined) trackServer(server)
    const rawUrl = req.url
    const https = hstsEnv !== false && isHttpsUrl(rawUrl)
    const qIdx = rawUrl.indexOf("?")
    const bad = checkMethodOverride(req, rawUrl, qIdx)
    if (bad !== null) {
      return finalizeSlow(methodOverrideRejected(bad), https, true, hstsEnv, null)
    }
    try {
      const out = fn(new RequestContext(req, EMPTY_PARAMS, staticCtx))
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

export function buildBunRoutes(
  compiledRoutes: readonly CompiledRoute[],
  dispatchUnmatched: (
    req: Request,
    https: boolean,
    booted: BootedState,
  ) => Response | Promise<Response>,
  getBooted: () => BootedState | null,
  ensureBootedAsync: () => Promise<BootedState>,
  dispatchWithEnv: DispatchWithEnvFn,
  hooks: HookPlugins,
  hasLifecycleHooks: boolean,
  hasDerives: boolean,
  envRequired: boolean,
  rejectMethodOverride: boolean,
  useHeaders: boolean,
  hstsEnv: string | false,
  rejectProtoKeys: boolean,
  maxJsonDepth: number,
  formatError?: ErrorFormatter,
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

  const compileVerbHandler = (cr: CompiledRoute, isParameterized: boolean): BunRouteHandler => {
    // Fast path 1: warm boot, no hooks/derives/env, no schemas/body, default error format.
    if (
      formatError === undefined &&
      warmBooted !== null &&
      !hasLifecycleHooks &&
      !hasDerives &&
      !envRequired &&
      !cr.hasAnyInput
    ) {
      const staticCtx = warmBooted.staticCtx as unknown as AppContext
      const fn = cr.handler
      const routeOverrides = cr.routeOverrides
      const mayMutateHeaders = cr.hasMiddleware
      const timeoutMs = cr.timeoutMs

      if (!rejectMethodOverride && !useHeaders && hstsEnv === false) {
        return compileMinimalHandler(fn, staticCtx, timeoutMs, isParameterized)
      }

      const checkUrl = rejectMethodOverride || hstsEnv !== false
      const canDirectPrebake = useHeaders && routeOverrides === null

      if (canDirectPrebake && rejectMethodOverride) {
        return compileSecureHandler(
          fn,
          staticCtx,
          timeoutMs,
          hstsEnv,
          mayMutateHeaders,
          isParameterized,
        )
      }

      return (req: Request, server?: unknown): Response | Promise<Response> => {
        if (server !== currentIpServer && server !== undefined) trackServer(server)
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
          const out = fn(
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
      formatError === undefined &&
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
      formatError === undefined &&
      warmBooted !== null &&
      !hasLifecycleHooks &&
      !hasDerives &&
      !envRequired &&
      cr.hasBodyMethod &&
      !cr.rawBody &&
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
        cr.bodyLimitBytes,
        rejectProtoKeys,
        maxJsonDepth,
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
    return (req: Request, server?: unknown): Response | Promise<Response> => {
      if (server !== currentIpServer && server !== undefined) trackServer(server)
      let https = false
      if (checkUrl) {
        const rawUrl = req.url
        https = hstsEnv !== false && isHttpsUrl(rawUrl)
        if (rejectMethodOverride) {
          const bad = checkMethodOverride(req, rawUrl, rawUrl.indexOf("?"))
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
      }
      const params = isParameterized
        ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS)
        : EMPTY_PARAMS
      const booted = getBooted()
      if (booted === null) {
        return ensureBootedAsync().then(
          (b) => dispatchWithEnv(cr, params, req, https, b),
          (e) => handleErrorSync(e, https, useHeaders, hstsEnv, false, formatError, req),
        )
      }
      return dispatchWithEnv(cr, params, req, https, booted)
    }
  }

  const shadowed = shadowedPaths(groups.map((group) => group.path))
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g]!
    const path = group.path
    const list = group.routes
    if (!isBunNativePath(path) || shadowed.has(path)) continue

    // Bun answers a mounted `Response` itself, which would skip every plugin hook.
    const nativeStatic = !hooks.hasPreRoute && !hasLifecycleHooks && !hooks.hasOnResponse
    const isParameterized = hasPathParams(path)

    if (hooks.hasPreRoute) {
      const slots = new MethodSlots<CompiledRoute>()
      let groupHasWs = false
      for (let i = 0; i < list.length; i++) {
        const cr = list[i]!
        slots.set(cr.method, cr)
        if ((cr.route.meta as Record<string, unknown>)[WS_ROUTE_META_KEY] === true) {
          groupHasWs = true
        }
      }
      map[path] = async (req: Request, server?: unknown): Promise<Response> => {
        if (server !== currentIpServer && server !== undefined) trackServer(server)
        if (groupHasWs && server !== undefined) bindUpgradeServer(req, server)
        const rawUrl = req.url
        const https = isHttpsUrl(rawUrl)
        if (rejectMethodOverride) {
          const bad = checkMethodOverride(req, rawUrl, rawUrl.indexOf("?"))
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
        let booted: BootedState
        try {
          booted = getBooted() ?? (await ensureBootedAsync())
          for (let i = 0; i < hooks.preRoute.length; i++) {
            const r = await hooks.preRoute[i]!({ req })
            if (r instanceof Response) {
              return finalizeSlow(r, https, useHeaders, hstsEnv, null)
            }
          }
        } catch (e) {
          return handleErrorSync(e, https, useHeaders, hstsEnv, false, formatError, req)
        }
        const cr = slots.lookup(req.method)
        // Bun picks this handler by path alone, so a less specific route may have the method.
        if (cr === null) return dispatchUnmatched(req, https, booted)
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
      const isWsRoute = (cr.route.meta as Record<string, unknown>)[WS_ROUTE_META_KEY] === true
      let entry: Response | BunRouteHandler =
        nativeStatic && cr.isStatic && cr.staticResponse !== null
          ? prepareStaticResponse(cr.staticResponse, useHeaders, cr.routeOverrides)
          : compileVerbHandler(cr, isParameterized)
      if (isWsRoute && typeof entry === "function") {
        const inner = entry
        entry = (req: Request, server?: unknown) => {
          if (server !== undefined) bindUpgradeServer(req, server)
          return inner(req, server)
        }
      }
      methodMap[cr.method] = entry
      if (cr.method === "GET" && !hasExplicitHead && !isWsRoute) {
        methodMap.HEAD = entry
      }
    }
    map[path] = methodMap
  }

  if (hooks.hasOnResponse) {
    const wrap =
      (handler: BunRouteHandler): BunRouteHandler =>
      (req, server) =>
        applyOnResponse(hooks, req, handler(req, server))
    for (const [path, entry] of Object.entries(map)) {
      if (typeof entry === "function") map[path] = wrap(entry)
      else if (!(entry instanceof Response)) {
        for (const [method, handler] of Object.entries(entry)) {
          if (typeof handler === "function") entry[method] = wrap(handler)
        }
      }
    }
  }
  return map
}

/** Bake default security headers and route overrides once, so Bun still serves natively. */
function prepareStaticResponse(
  res: Response,
  useHeaders: boolean,
  overrides: Readonly<Record<string, string>> | null,
): Response {
  if (!useHeaders && overrides === null) return res
  const copy = res.clone()
  if (useHeaders) {
    return applyDefaultHeaders(copy, {
      https: false,
      emitHsts: false,
      ...(overrides !== null && { overrides }),
    })
  }
  for (const k in overrides) {
    const v = overrides[k]
    if (v !== undefined) copy.headers.set(k.toLowerCase(), v)
  }
  return copy
}
