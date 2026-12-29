/**
 * Shared pre-compiled monomorphic fast-path dispatchers used by both `app.fetch()`
 * (Cloudflare Workers `workerd`, Deno, Node.js, in-process Bun) and `bun-routes.ts`
 * (`Bun.serve({ routes })`), including prebaked HTTP + HTTPS (HSTS) `ResponseInit`
 * objects so production HTTPS requests on Workers stay allocation-minimal.
 */

import { cloneStaticResponse, makeJsonResponse, makeTextResponse } from "@hyper/core/platform"
import {
  initJson200,
  initSecureJson200,
  initSecureText200,
  initText200,
  isPlainJsonValue,
} from "../http/response.ts"
import { parseQueryFromRawUrl } from "../http/url.ts"
import {
  applyDefaultHeadersDirect,
  applyHeaderOverrides,
  stripServerHeader,
} from "../security/defaults.ts"
import type { HandlerReturn } from "../types.ts"
import {
  type PreparedRoute,
  type RuntimeConfig,
  finishOutput,
  handleErrorSync,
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
import { EMPTY_PARAMS } from "./router.ts"

export type FastFetchFn = (
  req: Request,
  params: Record<string, string>,
  https: boolean,
) => Response | Promise<Response>

/** Apply security headers / overrides once onto a static `Response` without mutating the source. */
export function prepareStaticResponse(
  res: Response,
  useHeaders: boolean,
  overrides: Readonly<Record<string, string>> | null,
  https = false,
  emitHsts = false,
): Response {
  if (!useHeaders) {
    if (overrides === null) {
      return res.headers.has("server") ? stripServerHeader(cloneStaticResponse(res)) : res
    }
    return applyHeaderOverrides(cloneStaticResponse(res), overrides)
  }
  return applyDefaultHeadersDirect(
    cloneStaticResponse(res),
    https,
    emitHsts,
    overrides ?? undefined,
  )
}

function makeFinalizer(cr: PreparedRoute, rt: RuntimeConfig, https: boolean) {
  const useHeaders = rt.useHeaders
  const textInit = useHeaders ? initSecureText200(https) : initText200()
  const jsonInit = useHeaders ? initSecureJson200(https) : initJson200()
  const useDefaultJson = !useHeaders
  const finish = (v: HandlerReturn): Response | Promise<Response> => {
    if (typeof v === "string") return makeTextResponse(v, textInit)
    if (v !== null && typeof v === "object") {
      if (isPlainJsonValue(v)) return makeJsonResponse(v, jsonInit, useDefaultJson)
      if (v instanceof Response && !useHeaders) return stripServerHeader(v)
    }
    return finishOutput(v, https, rt, cr)
  }
  const onErr = (e: unknown): Response => handleErrorSync(e, https, rt, false)
  return [finish, onErr] as const
}

/** Build a monomorphic zero-`RequestContext` pure-input runner shared by `app.fetch()` and `Bun.serve`. */
export function compilePureRunner(
  cr: PreparedRoute,
  rt: RuntimeConfig,
  shape: HandlerShapeMask,
  needParams: boolean,
): FastFetchFn {
  const needQuery = (shape & HANDLER_QUERY) !== 0
  const call0 = cr.handler as () => HandlerReturn | Promise<HandlerReturn>
  const callPure = cr.handler as (input: PureHandlerInput) => HandlerReturn | Promise<HandlerReturn>
  const fastAsync = cr.timeoutMs === 0 && rt.formatError === undefined
  const [finishHttp, onErrHttp] = makeFinalizer(cr, rt, false)
  const [finishHttps, onErrHttps] = rt.emitHsts
    ? makeFinalizer(cr, rt, true)
    : [finishHttp, onErrHttp]

  if (fastAsync) {
    if (shape === HANDLER_ZERO_ARG) {
      if (!rt.emitHsts) {
        return () => {
          try {
            const out = call0()
            return out instanceof Promise ? out.then(finishHttp, onErrHttp) : finishHttp(out)
          } catch (e) {
            return handleErrorSync(e, false, rt, false)
          }
        }
      }
      return (req, _params, https) => {
        try {
          const out = call0()
          const fin = https ? finishHttps : finishHttp
          return out instanceof Promise ? out.then(fin, https ? onErrHttps : onErrHttp) : fin(out)
        } catch (e) {
          return handleErrorSync(e, https, rt, false, req)
        }
      }
    }

    if (!needQuery) {
      if (!rt.emitHsts) {
        return (req, params) => {
          try {
            const out = callPure({ params: needParams ? params : EMPTY_PARAMS, req })
            return out instanceof Promise ? out.then(finishHttp, onErrHttp) : finishHttp(out)
          } catch (e) {
            return handleErrorSync(e, false, rt, false, req)
          }
        }
      }
      return (req, params, https) => {
        try {
          const out = callPure({ params: needParams ? params : EMPTY_PARAMS, req })
          const fin = https ? finishHttps : finishHttp
          return out instanceof Promise ? out.then(fin, https ? onErrHttps : onErrHttp) : fin(out)
        } catch (e) {
          return handleErrorSync(e, https, rt, false, req)
        }
      }
    }

    return (req, params, https) => {
      try {
        const out = callPure({
          params: needParams ? params : EMPTY_PARAMS,
          query: parseQueryFromRawUrl(req.url),
          req,
        })
        const fin = https ? finishHttps : finishHttp
        return out instanceof Promise ? out.then(fin, https ? onErrHttps : onErrHttp) : fin(out)
      } catch (e) {
        return handleErrorSync(e, https, rt, false, req)
      }
    }
  }

  return (req, params, https) => {
    try {
      const out =
        shape === HANDLER_ZERO_ARG
          ? call0()
          : callPure(
              needQuery
                ? {
                    params: needParams ? params : EMPTY_PARAMS,
                    query: parseQueryFromRawUrl(req.url),
                    req,
                  }
                : { params: needParams ? params : EMPTY_PARAMS, req },
            )
      return finishOutput(out, https, rt, cr, req)
    } catch (e) {
      return handleErrorSync(e, https, rt, false, req)
    }
  }
}

/**
 * Compile a zero-`RequestContext` monomorphic `fetch()` handler for eligible routes,
 * or return `null` to fall back to the standard `RequestContext` path.
 */
export function compileFastFetch(cr: PreparedRoute, rt: RuntimeConfig): FastFetchFn | null {
  if (cr.hasInput || rt.hooks.hasLifecycle || rt.hooks.derive.length > 0) return null

  const staticRes = cr.route.staticResponse
  if (staticRes !== undefined) {
    const bakedHttp = prepareStaticResponse(staticRes, rt.useHeaders, cr.headers)
    if (!rt.emitHsts) return () => cloneStaticResponse(bakedHttp)
    const bakedHttps = prepareStaticResponse(staticRes, rt.useHeaders, cr.headers, true, true)
    return (_req, _params, https) => cloneStaticResponse(https ? bakedHttps : bakedHttp)
  }

  if (cr.rawBody || cr.headers !== null) return null

  const shape = classifyHandler(cr.handler)
  if (shape === -1 || (shape & HANDLER_BODY) !== 0) return null
  return compilePureRunner(cr, rt, shape, (shape & HANDLER_PARAMS) !== 0)
}
