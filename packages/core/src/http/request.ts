/**
 * Lazy, size-capped, prototype-safe request body parsing and the `BODY_RUNTIME`
 * capability attached to body-bearing verbs (`post`/`put`/`patch`/`delete`).
 */

import { RequestContext } from "../runtime/context.ts"
import {
  BUN_BODY_LIMIT,
  type PreparedRoute,
  type RuntimeConfig,
  finishOutput,
  handleErrorSync,
  rejectOverrideIfNeeded,
} from "../runtime/dispatch.ts"
import type { BootedState } from "../runtime/plugins.ts"
import { EMPTY_PARAMS } from "../runtime/router.ts"
import {
  SchemaValidationError,
  type StandardSchemaV1Props,
  type StandardSchemaV1Result,
  isThenable,
} from "../schema/standard.ts"
import {
  DEFAULT_BODY_LIMIT_BYTES,
  DEFAULT_MAX_JSON_DEPTH,
  PrototypePollutionError,
  assertJsonDepthText,
  assertNoProtoKeys,
  assertSafeJson,
  isForbiddenJsonKey,
} from "../security/defaults.ts"
import { HyperError } from "../security/error.ts"
import { settle } from "../security/timeout.ts"
import type { AppContext, BodyRuntime, BunRouteHandler, HandlerReturn } from "../types.ts"
import { clientIp, currentIpServer, setClientIp, trackServer } from "./client-ip.ts"
import { initSecureJson200, initSecureText200, isPlainJsonValue } from "./response.ts"
import { isHttpsUrl } from "./url.ts"

type BunRequestWithParams = Request & { readonly params?: Record<string, string> }

let utf8Decoder: TextDecoder | null = null
const decodeUtf8 = (b: Uint8Array): string => (utf8Decoder ??= new TextDecoder()).decode(b)

export interface ReadBodyOptions {
  readonly maxBytes?: number
  readonly rejectProtoKeys?: boolean
  readonly maxJsonDepth?: number
  /** True only when `Content-Length` has already been enforced by `Bun.serve`'s HTTP parser. */
  readonly socketFramed?: boolean
}

/** Read a request body as raw bytes, enforcing `maxBytes` across streamed chunks. */
export async function readBytesBody(
  req: Request,
  opts: ReadBodyOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const max = opts.maxBytes ?? DEFAULT_BODY_LIMIT_BYTES
  if (!req.body) return new Uint8Array(0)
  const cl = req.headers.get("content-length")
  if (cl !== null) {
    const declared = parseStrictContentLength(cl)
    if (declared > max) throw payloadTooLarge(declared, max)
  }

  let first: Uint8Array | null = null
  let chunks: Uint8Array[] | null = null
  let total = 0
  const reader = req.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > max) throw payloadTooLarge(total, max)
      if (first === null) {
        first = value
      } else if (chunks === null) {
        chunks = [first, value]
      } else {
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock?.()
  }
  if (first === null) return new Uint8Array(0)
  if (chunks === null) return first as Uint8Array<ArrayBuffer>
  const out = new Uint8Array(total)
  let offset = 0
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i]!, offset)
    offset += chunks[i]!.byteLength
  }
  return out
}

/** Read a request body as UTF-8 text, enforcing `maxBytes`. */
export async function readTextBody(req: Request, opts: ReadBodyOptions = {}): Promise<string> {
  const max = opts.maxBytes ?? DEFAULT_BODY_LIMIT_BYTES
  if (!req.body) return ""

  if (opts.socketFramed) {
    const cl = req.headers.get("content-length")
    if (cl !== null) {
      const declared = parseStrictContentLength(cl)
      if (declared > max) throw payloadTooLarge(declared, max)
      if (declared > 0) {
        const text = await req.text()
        if (text.length * 3 > max) {
          const actual = Buffer.byteLength(text)
          if (actual > max) throw payloadTooLarge(actual, max)
        }
        return text
      }
    }
  }

  const bytes = await readBytesBody(req, opts)
  return bytes.byteLength === 0 ? "" : decodeUtf8(bytes)
}

/** Parse a JSON request body with size, depth, and prototype-pollution guards. */
export async function parseJsonBody(req: Request, opts: ReadBodyOptions = {}): Promise<unknown> {
  const text = await readTextBody(req, opts)
  if (text === "") return undefined

  const maxDepth = opts.maxJsonDepth ?? DEFAULT_MAX_JSON_DEPTH
  if (maxDepth > 0 && text.length > maxDepth * 2) assertJsonDepthText(text, maxDepth)

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    throw invalidJsonError(e)
  }
  if (opts.rejectProtoKeys !== false) assertNoProtoKeys(parsed)
  return parsed
}

/** True for `application/json` and structured suffixes like `application/vnd.api+json`. */
export function isJsonType(contentType: string): boolean {
  if (contentType === "application/json" || contentType.startsWith("application/json;")) return true
  const semi = contentType.indexOf(";")
  const type = (semi < 0 ? contentType : contentType.slice(0, semi)).trim().toLowerCase()
  return type === "application/json" || type.endsWith("+json")
}

/** Parse a request body according to its `Content-Type` header. */
export async function parseBodyAuto(req: Request, opts: ReadBodyOptions = {}): Promise<unknown> {
  const rawCt = req.headers.get("content-type")
  if (!rawCt || isJsonType(rawCt)) return parseJsonBody(req, opts)
  const ct = rawCt.toLowerCase()
  if (ct.startsWith("text/")) return readTextBody(req, opts)
  if (ct.startsWith("application/x-www-form-urlencoded")) {
    const out: Record<string, string> = {}
    new URLSearchParams(await readTextBody(req, opts)).forEach((v, k) => {
      if (!isForbiddenJsonKey(k)) out[k] = v
    })
    return out
  }
  if (ct.startsWith("multipart/form-data")) {
    const bytes = await readBytesBody(req, opts)
    try {
      return await new Response(bytes, { headers: { "content-type": rawCt } }).formData()
    } catch (e) {
      throw new HyperError({
        status: 400,
        code: "invalid_form_data",
        message: "Request body is not valid multipart/form-data.",
        fix: "Send a multipart body whose boundary matches the Content-Type header.",
        cause: e,
      })
    }
  }
  return (await readBytesBody(req, opts)).buffer
}

/** Wrap a body stream so it errors with 413 as soon as cumulative bytes exceed `maxBytes`. */
export function limitBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): ReadableStream<Uint8Array> {
  let total = 0
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength
        if (total > maxBytes) controller.error(payloadTooLarge(total, maxBytes))
        else controller.enqueue(chunk)
      },
    }),
  )
}

export function payloadTooLarge(got: number, max: number): HyperError {
  return new HyperError({
    status: 413,
    code: "body_too_large",
    message: `Request body exceeds the ${max}-byte limit (got ${got} bytes).`,
    why: "Hyper caps request bodies by default to prevent memory-exhaustion DoS.",
    fix: "Send a smaller payload, or raise `bodyLimitBytes` for this route or in `security`.",
  })
}

function protoToHyperError(e: PrototypePollutionError): HyperError {
  return new HyperError({
    status: 400,
    code: "prototype_pollution_rejected",
    message: e.message,
    why: "Request JSON contained a forbidden prototype-chain key (__proto__, constructor, or prototype).",
    fix: "Remove forbidden keys from the JSON payload.",
  })
}

function invalidJsonError(err: unknown): HyperError {
  return new HyperError({
    status: 400,
    code: "invalid_json",
    message: "Request body is not valid JSON.",
    why: err instanceof Error ? err.message : String(err),
    fix: "Ensure the payload is well-formed JSON and the Content-Type header matches.",
    cause: err,
  })
}

function validateParsedJson(
  parsed: unknown,
  byteLen: number,
  maxDepth: number,
  rejectProtoKeys: boolean,
): unknown {
  try {
    if (maxDepth > 0 && byteLen > maxDepth * 2) {
      assertSafeJson(parsed, maxDepth, rejectProtoKeys)
    } else if (rejectProtoKeys) {
      assertNoProtoKeys(parsed)
    }
  } catch (e) {
    if (e instanceof PrototypePollutionError) throw protoToHyperError(e)
    throw e
  }
  return parsed
}

function mapJsonReadError(err: unknown): unknown {
  if (err instanceof HyperError) return err
  if (err instanceof Error && err.message === BUN_BODY_LIMIT) return err
  return invalidJsonError(err)
}

function parseBodyForRuntime(req: Request, opts: ReadBodyOptions): Promise<unknown> {
  const rawCt = req.headers.get("content-type")
  if (rawCt !== null && isJsonType(rawCt)) {
    const clHeader = req.headers.get("content-length")
    if (clHeader !== null) {
      const cl = parseStrictContentLength(clHeader)
      const max = opts.maxBytes ?? DEFAULT_BODY_LIMIT_BYTES
      if (cl > max) return Promise.reject(payloadTooLarge(cl, max))
      if (cl > 0 && opts.socketFramed) {
        const maxDepth = opts.maxJsonDepth ?? DEFAULT_MAX_JSON_DEPTH
        const rejectProtoKeys = opts.rejectProtoKeys !== false
        return req.json().then(
          (parsed) => validateParsedJson(parsed, cl, maxDepth, rejectProtoKeys),
          (err) => {
            throw mapJsonReadError(err)
          },
        )
      }
    }
  }
  return parseBodyAuto(req, opts).catch((e) => {
    if (e instanceof PrototypePollutionError) throw protoToHyperError(e)
    throw e
  })
}

function limitRawRequest(req: Request, maxBytes: number): Request {
  const declared = req.headers.get("content-length")
  if (declared !== null) {
    const parsed = parseStrictContentLength(declared)
    if (parsed > maxBytes) throw payloadTooLarge(parsed, maxBytes)
  }
  if (req.body === null) return req
  const limited = new Request(req, { body: limitBody(req.body, maxBytes) })
  const ip = clientIp(req)
  if (ip !== null) setClientIp(limited, ip)
  return limited
}

function parseStrictContentLength(raw: string): number {
  let start = 0
  let end = raw.length
  while (start < end && raw.charCodeAt(start) <= 32) start++
  while (end > start && raw.charCodeAt(end - 1) <= 32) end--
  if (start === end) return -1
  let n = 0
  for (let i = start; i < end; i++) {
    const d = raw.charCodeAt(i) - 48
    if (d < 0 || d > 9) return -1
    n = n * 10 + d
    if (!Number.isSafeInteger(n)) return Number.POSITIVE_INFINITY
  }
  return n
}

const identityResponse = (res: Response): Response => res

function finishValidatedBody(
  res: StandardSchemaV1Result<unknown>,
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  rt: RuntimeConfig,
  staticCtx: AppContext,
): Response | Promise<Response> {
  try {
    if (res.issues !== undefined && res.issues.length > 0) {
      return handleErrorSync(new SchemaValidationError(res.issues), https, rt, false, req)
    }
    const ictx = new RequestContext(req, params, staticCtx, (res as { value: unknown }).value)
    return finishOutput(cr.handler(ictx), https, rt, cr, req, ictx, false)
  } catch (e) {
    return handleErrorSync(e, https, rt, false, req)
  }
}

function handleParsedJsonPost(
  parsed: unknown,
  bodyBytes: number,
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  rt: RuntimeConfig,
  staticCtx: AppContext,
  bodyStandard: StandardSchemaV1Props<unknown, unknown> | null,
): Response | Promise<Response> {
  try {
    validateParsedJson(parsed, bodyBytes, rt.maxJsonDepth, rt.rejectProtoKeys)
    if (bodyStandard !== null) {
      const r = bodyStandard.validate(parsed)
      if (isThenable<StandardSchemaV1Result<unknown>>(r)) {
        return Promise.resolve(r).then(
          (res) => finishValidatedBody(res, cr, params, req, https, rt, staticCtx),
          (e) => handleErrorSync(e, https, rt, false, req),
        )
      }
      return finishValidatedBody(r, cr, params, req, https, rt, staticCtx)
    }
    const ictx = new RequestContext(req, params, staticCtx, parsed)
    return finishOutput(cr.handler(ictx), https, rt, cr, req, ictx, false)
  } catch (e) {
    return handleErrorSync(e, https, rt, false, req)
  }
}

function fastJsonPost(
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  rt: RuntimeConfig,
  staticCtx: AppContext,
  socketFramed = false,
): Response | Promise<Response> | null {
  const h = req.headers
  const ct = h.get("content-type")
  const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
  if (clHeader === null) return null
  const cl = parseStrictContentLength(clHeader)
  if (cl <= 0) return null
  const limit = cr.bodyLimitBytes
  if (cl > limit) return handleErrorSync(payloadTooLarge(cl, limit), https, rt, false, req)
  const bodyStandard = cr.bodyStandard
  const timeoutMs = cr.timeoutMs

  if (socketFramed) {
    const onParsed = (parsed: unknown): Response | Promise<Response> =>
      handleParsedJsonPost(parsed, cl, cr, params, req, https, rt, staticCtx, bodyStandard)
    const onErr = (err: unknown): Response =>
      handleErrorSync(mapJsonReadError(err), https, rt, false, req)
    const p = req.json().then(onParsed, onErr)
    return timeoutMs > 0
      ? settle(p, timeoutMs, identityResponse, (e) => handleErrorSync(e, https, rt, false, req))
      : p
  }

  // Unframed `app.fetch()` can carry a spoofed `Content-Length` on a `ReadableStream`;
  // stream through `readBytesBody` so RAM usage is always capped at `limit`.
  const onBytes = (bytes: Uint8Array<ArrayBuffer>): Response | Promise<Response> => {
    const text = bytes.byteLength === 0 ? "" : decodeUtf8(bytes)
    if (text === "") {
      return handleParsedJsonPost(undefined, 0, cr, params, req, https, rt, staticCtx, bodyStandard)
    }
    if (rt.maxJsonDepth > 0 && text.length > rt.maxJsonDepth * 2) {
      try {
        assertJsonDepthText(text, rt.maxJsonDepth)
      } catch (e) {
        return handleErrorSync(e, https, rt, false, req)
      }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (e) {
      return handleErrorSync(invalidJsonError(e), https, rt, false, req)
    }
    // Depth was already validated on `text` above; pass `0` so only proto-key check runs.
    return handleParsedJsonPost(parsed, 0, cr, params, req, https, rt, staticCtx, bodyStandard)
  }
  const onErr = (err: unknown): Response =>
    handleErrorSync(mapJsonReadError(err), https, rt, false, req)
  const p = readBytesBody(req, { maxBytes: limit }).then(onBytes, onErr)
  return timeoutMs > 0
    ? settle(p, timeoutMs, identityResponse, (e) => handleErrorSync(e, https, rt, false, req))
    : p
}

/** Single-Promise Bun native fast path for JSON POST/PUT/PATCH routes. */
function compileJsonPost(
  cr: PreparedRoute,
  rt: RuntimeConfig,
  bodyStandard: StandardSchemaV1Props<unknown, unknown> | null,
  isParam: boolean,
  warmBooted: BootedState | null,
  getBooted: () => BootedState | null,
  bootForRequest: (
    req: Request,
    https: boolean,
    onReady: (booted: BootedState) => Response | Promise<Response>,
  ) => Response | Promise<Response>,
  dispatchWithScope: (
    cr: PreparedRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
    socketFramed?: boolean,
  ) => Response | Promise<Response>,
): BunRouteHandler {
  const fn = cr.handler
  const limit = cr.bodyLimitBytes
  const timeoutMs = cr.timeoutMs
  const maxDepth = rt.maxJsonDepth
  const rejectProto = rt.rejectProtoKeys
  const useHeaders = rt.useHeaders
  const noRouteHeaders = cr.headers === null
  const emitHstsPossible = rt.emitHsts
  const checkOverride = rt.rejectMethodOverride

  const invokeDirect = (
    body: unknown,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    staticCtx: AppContext,
  ): Response | Promise<Response> => {
    const ictx = new RequestContext(req, params, staticCtx, body)
    const out = fn(ictx)
    if (noRouteHeaders && !ictx.hasResponseSideEffects) {
      if (typeof out === "string") {
        return useHeaders
          ? new Response(out, initSecureText200(https && emitHstsPossible))
          : new Response(out)
      }
      if (out !== null && typeof out === "object" && isPlainJsonValue(out)) {
        return useHeaders
          ? Response.json(out, initSecureJson200(https && emitHstsPossible))
          : Response.json(out)
      }
    }
    return finishOutput(out, https, rt, cr, req, ictx, false)
  }

  const runParsed = (
    parsed: unknown,
    cl: number,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    staticCtx: AppContext,
  ): Response | Promise<Response> => {
    try {
      validateParsedJson(parsed, cl, maxDepth, rejectProto)
      if (bodyStandard !== null) {
        const r = bodyStandard.validate(parsed)
        if (isThenable<StandardSchemaV1Result<unknown>>(r)) {
          return Promise.resolve(r).then(
            (res) => {
              try {
                if (res.issues !== undefined && res.issues.length > 0) {
                  return handleErrorSync(
                    new SchemaValidationError(res.issues),
                    https,
                    rt,
                    false,
                    req,
                  )
                }
                return invokeDirect(
                  (res as { value: unknown }).value,
                  params,
                  req,
                  https,
                  staticCtx,
                )
              } catch (e) {
                return handleErrorSync(e, https, rt, false, req)
              }
            },
            (e) => handleErrorSync(e, https, rt, false, req),
          )
        }
        if (r.issues !== undefined && r.issues.length > 0) {
          return handleErrorSync(new SchemaValidationError(r.issues), https, rt, false, req)
        }
        return invokeDirect((r as { value: unknown }).value, params, req, https, staticCtx)
      }
      return invokeDirect(parsed, params, req, https, staticCtx)
    } catch (e) {
      return handleErrorSync(e, https, rt, false, req)
    }
  }

  const badHttp = (err: unknown): Response => handleErrorSync(mapJsonReadError(err), false, rt)
  const badHttps = (err: unknown): Response => handleErrorSync(mapJsonReadError(err), true, rt)

  if (warmBooted !== null && !rt.checkUrl && timeoutMs === 0) {
    const staticCtx = warmBooted.staticCtx
    if (!isParam) {
      return (req: Request, server?: unknown): Response | Promise<Response> => {
        if (server !== currentIpServer && server !== undefined) trackServer(server)
        const h = req.headers
        const ct = h.get("content-type")
        const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
        if (clHeader === null)
          return dispatchWithScope(cr, EMPTY_PARAMS, req, false, warmBooted, true)
        const cl = parseStrictContentLength(clHeader)
        if (cl <= 0) return dispatchWithScope(cr, EMPTY_PARAMS, req, false, warmBooted, true)
        if (cl > limit) return handleErrorSync(payloadTooLarge(cl, limit), false, rt, false, req)
        return req
          .json()
          .then(
            (parsed: unknown) => runParsed(parsed, cl, EMPTY_PARAMS, req, false, staticCtx),
            badHttp,
          )
      }
    }
    return (req: Request, server?: unknown): Response | Promise<Response> => {
      if (server !== currentIpServer && server !== undefined) trackServer(server)
      const h = req.headers
      const ct = h.get("content-type")
      const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
      const params = (req as BunRequestWithParams).params ?? EMPTY_PARAMS
      if (clHeader === null) return dispatchWithScope(cr, params, req, false, warmBooted, true)
      const cl = parseStrictContentLength(clHeader)
      if (cl <= 0) return dispatchWithScope(cr, params, req, false, warmBooted, true)
      if (cl > limit) return handleErrorSync(payloadTooLarge(cl, limit), false, rt, false, req)
      return req
        .json()
        .then((parsed: unknown) => runParsed(parsed, cl, params, req, false, staticCtx), badHttp)
    }
  }

  return (req: Request, server?: unknown): Response | Promise<Response> => {
    if (server !== currentIpServer && server !== undefined) trackServer(server)
    const h = req.headers
    let https = false
    if (checkOverride || emitHstsPossible) {
      const rawUrl = req.url
      if (emitHstsPossible) https = isHttpsUrl(rawUrl)
      if (checkOverride) {
        const rej = rejectOverrideIfNeeded(req, rawUrl, rawUrl.indexOf("?"), https, rt, h)
        if (rej !== null) return rej
      }
    }
    const params = isParam ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS) : EMPTY_PARAMS
    const booted = warmBooted ?? getBooted()
    if (booted === null) {
      return bootForRequest(req, https, (b) => dispatchWithScope(cr, params, req, https, b, true))
    }
    if (booted.wrapScope !== undefined) {
      return dispatchWithScope(cr, params, req, https, booted, true)
    }
    const ct = h.get("content-type")
    const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
    if (clHeader === null) return dispatchWithScope(cr, params, req, https, booted, true)
    const cl = parseStrictContentLength(clHeader)
    if (cl <= 0) return dispatchWithScope(cr, params, req, https, booted, true)
    if (cl > limit) return handleErrorSync(payloadTooLarge(cl, limit), https, rt, false, req)

    const staticCtx = booted.staticCtx
    const p = req
      .json()
      .then(
        (parsed: unknown) => runParsed(parsed, cl, params, req, https, staticCtx),
        https ? badHttps : badHttp,
      )
    return timeoutMs > 0
      ? settle(p, timeoutMs, identityResponse, (e) => handleErrorSync(e, https, rt, false, req))
      : p
  }
}

function invokeLifecycleBody(
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  ctx: AppContext,
  body: unknown,
  onDone: (ictx: RequestContext, out: HandlerReturn) => Response | Promise<Response>,
  onError: (err: unknown) => Response | Promise<Response>,
): Response | Promise<Response> {
  try {
    const ictx = new RequestContext(req, params, ctx, body, ctx)
    const out = cr.handler(ictx)
    if (!isThenable<HandlerReturn>(out)) return onDone(ictx, out)
    return Promise.resolve(out).then((v) => onDone(ictx, v), onError)
  } catch (e) {
    return onError(e)
  }
}

/** Single-Promise native `req.json()` path for socket-framed lifecycle/derive POST routes. */
function lifecycleJsonPost(
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  rt: RuntimeConfig,
  ctx: AppContext,
  onDone: (ictx: RequestContext, out: HandlerReturn) => Response | Promise<Response>,
  onError: (err: unknown) => Response | Promise<Response>,
): Response | Promise<Response> | null {
  const h = req.headers
  const ct = h.get("content-type")
  const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
  if (clHeader === null) return null
  const cl = parseStrictContentLength(clHeader)
  if (cl <= 0) return null
  const limit = cr.bodyLimitBytes
  if (cl > limit) return onError(payloadTooLarge(cl, limit))
  const bodyStandard = cr.bodyStandard

  const onParsed = (parsed: unknown): Response | Promise<Response> => {
    try {
      validateParsedJson(parsed, cl, rt.maxJsonDepth, rt.rejectProtoKeys)
      if (bodyStandard === null) {
        return invokeLifecycleBody(cr, params, req, ctx, parsed, onDone, onError)
      }
      const v = bodyStandard.validate(parsed)
      if (isThenable<StandardSchemaV1Result<unknown>>(v)) {
        return Promise.resolve(v).then((res) => {
          try {
            return res.issues !== undefined && res.issues.length > 0
              ? onError(new SchemaValidationError(res.issues))
              : invokeLifecycleBody(
                  cr,
                  params,
                  req,
                  ctx,
                  (res as { readonly value: unknown }).value,
                  onDone,
                  onError,
                )
          } catch (e) {
            return onError(e)
          }
        }, onError)
      }
      return v.issues !== undefined && v.issues.length > 0
        ? onError(new SchemaValidationError(v.issues))
        : invokeLifecycleBody(
            cr,
            params,
            req,
            ctx,
            (v as { readonly value: unknown }).value,
            onDone,
            onError,
          )
    } catch (e) {
      return onError(e)
    }
  }
  const onReadErr = (err: unknown): Response | Promise<Response> => onError(mapJsonReadError(err))
  const p = req.json().then(onParsed, onReadErr)
  return cr.timeoutMs > 0 ? settle(p, cr.timeoutMs, (res: Response) => res, onError) : p
}

/** Body-parsing capability attached by body-bearing verbs so GET-only apps tree-shake `request.ts`. */
export const BODY_RUNTIME: BodyRuntime = {
  parseBody: parseBodyForRuntime,
  limitReq: limitRawRequest,
  fastJsonPost,
  lifecycleJsonPost,
  compileJsonPost,
} satisfies BodyRuntime
