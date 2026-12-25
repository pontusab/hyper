/**
 * Lazy, size-capped, prototype-safe request body parsing and the `BODY_RUNTIME`
 * capability attached to body-bearing verbs (`post`/`put`/`patch`/`delete`).
 */

import { RequestContext } from "../runtime/context.ts"
import {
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
  CONSTRUCTOR_KEY,
  DEFAULT_BODY_LIMIT_BYTES,
  DEFAULT_MAX_JSON_DEPTH,
  PrototypePollutionError,
  assertJsonDepthText,
  assertNoProtoKeys,
  assertSafeJson,
  isForbiddenJsonKey,
} from "../security/defaults.ts"
import { HyperError } from "../security/error.ts"
import type { AppContext, BodyRuntime, BunRouteHandler } from "../types.ts"
import { clientIp, currentIpServer, setClientIp, trackServer } from "./client-ip.ts"
import { isHttpsUrl } from "./url.ts"

type BunRequestWithParams = Request & { readonly params?: Record<string, string> }

let utf8Decoder: TextDecoder | null = null
const decodeUtf8 = (b: Uint8Array): string => (utf8Decoder ??= new TextDecoder()).decode(b)

function jsonSafeReviver(key: string, value: unknown): unknown {
  if (isForbiddenJsonKey(key)) throw new PrototypePollutionError(key, [])
  return value
}

export interface ReadBodyOptions {
  readonly maxBytes?: number
  readonly rejectProtoKeys?: boolean
  readonly maxJsonDepth?: number
}

/** Read a request body as raw bytes, enforcing `maxBytes` across streamed chunks. */
export async function readBytesBody(
  req: Request,
  opts: ReadBodyOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const max = opts.maxBytes ?? DEFAULT_BODY_LIMIT_BYTES
  if (!req.body) return new Uint8Array(0)
  const cl = req.headers.get("content-length")?.trim()
  if (cl && /^\d+$/.test(cl)) {
    const declared = Number(cl)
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

  const cl = req.headers.get("content-length")?.trim()
  if (cl && /^\d+$/.test(cl)) {
    const declared = Number(cl)
    if (Number.isSafeInteger(declared)) {
      if (declared > max) throw payloadTooLarge(declared, max)
      if (declared > 0) {
        const text = await req.text()
        // Worst-case UTF-8 expansion is 3 bytes per UTF-16 code unit; only call byteLength if near cap.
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

  const needsGuard =
    opts.rejectProtoKeys !== false &&
    (text.includes("__proto__") ||
      text.includes(CONSTRUCTOR_KEY) ||
      text.includes("prototype") ||
      text.includes("\\u"))

  let parsed: unknown
  try {
    parsed = needsGuard ? JSON.parse(text, jsonSafeReviver) : JSON.parse(text)
  } catch (e) {
    if (e instanceof PrototypePollutionError) throw e
    throw invalidJsonError(e)
  }
  if (needsGuard) assertNoProtoKeys(parsed)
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

async function parseBodyForRuntime(req: Request, opts: ReadBodyOptions): Promise<unknown> {
  try {
    return await parseBodyAuto(req, opts)
  } catch (e) {
    if (e instanceof PrototypePollutionError) throw protoToHyperError(e)
    throw e
  }
}

function limitRawRequest(req: Request, maxBytes: number): Request {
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
    if (!Number.isSafeInteger(n)) return -1
  }
  return n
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
    if (rt.maxJsonDepth > 0 && bodyBytes > rt.maxJsonDepth * 2) {
      assertSafeJson(parsed, rt.maxJsonDepth, rt.rejectProtoKeys)
    } else if (rt.rejectProtoKeys) {
      assertNoProtoKeys(parsed)
    }
    const fn = cr.handler
    if (bodyStandard !== null) {
      const r = bodyStandard.validate(parsed)
      const done = (res: StandardSchemaV1Result<unknown>): Response | Promise<Response> => {
        if (res.issues?.length) throw new SchemaValidationError(res.issues)
        const ictx = new RequestContext(req, params, staticCtx, (res as { value: unknown }).value)
        return finishOutput(fn(ictx), https, rt, cr, req, ictx)
      }
      return isThenable<StandardSchemaV1Result<unknown>>(r)
        ? Promise.resolve(r).then(done, (e) => handleErrorSync(e, https, rt))
        : done(r)
    }
    const ictx = new RequestContext(req, params, staticCtx, parsed)
    return finishOutput(fn(ictx), https, rt, cr, req, ictx)
  } catch (e) {
    return handleErrorSync(
      e instanceof PrototypePollutionError ? protoToHyperError(e) : e,
      https,
      rt,
    )
  }
}

function fastJsonPost(
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  https: boolean,
  rt: RuntimeConfig,
  staticCtx: AppContext,
): Response | Promise<Response> | null {
  const h = req.headers
  const ct = h.get("content-type")
  const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
  if (clHeader === null) return null
  const cl = parseStrictContentLength(clHeader)
  if (cl <= 0) return null
  const limit = cr.bodyLimitBytes
  if (cl > limit) return handleErrorSync(payloadTooLarge(cl, limit), https, rt)
  const bodyStandard = cr.route.body ? cr.route.body["~standard"] : null

  // In-process `app.fetch()` is not socket-framed, so re-verify actual byte length on text.
  return req.text().then(
    (text): Response | Promise<Response> => {
      if (text.length * 3 > limit) {
        const actual = Buffer.byteLength(text)
        if (actual > limit) return handleErrorSync(payloadTooLarge(actual, limit), https, rt)
      }
      if (rt.maxJsonDepth > 0 && text.length > rt.maxJsonDepth * 2) {
        try {
          assertJsonDepthText(text, rt.maxJsonDepth)
        } catch (e) {
          return handleErrorSync(e, https, rt)
        }
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (e) {
        return handleErrorSync(invalidJsonError(e), https, rt)
      }
      return handleParsedJsonPost(
        parsed,
        text.length,
        cr,
        params,
        req,
        https,
        rt,
        staticCtx,
        bodyStandard,
      )
    },
    (err: unknown) => handleErrorSync(invalidJsonError(err), https, rt),
  )
}

/** Single-Promise Bun native fast path for JSON POST/PUT/PATCH routes. */
function compileJsonPost(
  cr: PreparedRoute,
  rt: RuntimeConfig,
  staticCtx: AppContext,
  bodyStandard: StandardSchemaV1Props<unknown, unknown> | null,
  isParam: boolean,
  warmBooted: BootedState,
  dispatchWithScope: (
    cr: PreparedRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
  ) => Response | Promise<Response>,
): BunRouteHandler {
  const limit = cr.bodyLimitBytes
  const badHttp = (err: unknown): Response => handleErrorSync(invalidJsonError(err), false, rt)
  const badHttps = (err: unknown): Response => handleErrorSync(invalidJsonError(err), true, rt)

  return (req: Request, server?: unknown): Response | Promise<Response> => {
    if (server !== currentIpServer && server !== undefined) trackServer(server)
    const h = req.headers
    let https = false
    if (rt.checkUrl) {
      const rawUrl = req.url
      https = rt.hstsEnv !== false && isHttpsUrl(rawUrl)
      if (rt.rejectMethodOverride) {
        const rej = rejectOverrideIfNeeded(req, rawUrl, rawUrl.indexOf("?"), https, rt, h)
        if (rej !== null) return rej
      }
    }
    const params = isParam ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS) : EMPTY_PARAMS
    const ct = h.get("content-type")
    const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
    if (clHeader === null) return dispatchWithScope(cr, params, req, https, warmBooted)
    const cl = parseStrictContentLength(clHeader)
    if (cl <= 0) return dispatchWithScope(cr, params, req, https, warmBooted)
    if (cl > limit) return handleErrorSync(payloadTooLarge(cl, limit), https, rt)

    return req
      .json()
      .then(
        (parsed: unknown) =>
          handleParsedJsonPost(parsed, cl, cr, params, req, https, rt, staticCtx, bodyStandard),
        https ? badHttps : badHttp,
      )
  }
}

/** Body-parsing capability attached by body-bearing verbs so GET-only apps tree-shake `request.ts`. */
export const BODY_RUNTIME: BodyRuntime = {
  parseBody: parseBodyForRuntime,
  limitReq: limitRawRequest,
  fastJsonPost,
  compileJsonPost,
} satisfies BodyRuntime
