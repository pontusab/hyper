/**
 * Lazy, size-capped, prototype-safe request body parsing and the `BODY_RUNTIME`
 * capability attached to body-bearing verbs (`post`/`put`/`patch`/`delete`).
 */

import { makeDerivedRequest, utf8ByteLength } from "@hyper/core/platform"
import type { DeriveRequestOptions } from "../platform/types.ts"
import { inheritBodyContext, RequestContext } from "../runtime/context.ts"
import {
  BUN_BODY_LIMIT,
  type PreparedRoute,
  type RuntimeConfig,
  finishOutput,
  handleErrorSync,
  rejectOverrideIfNeeded,
} from "../runtime/dispatch.ts"
import {
  HANDLER_BODY,
  HANDLER_PARAMS,
  type PureHandlerInput,
  classifyHandler,
} from "../runtime/handler-shape.ts"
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

/** Default upper bound on fields accepted from a single `FormData` or URL-encoded form body. */
export const DEFAULT_MAX_FORM_FIELDS = 1_000

export interface ReadBodyOptions {
  readonly maxBytes?: number
  readonly rejectProtoKeys?: boolean
  readonly maxJsonDepth?: number
  /** True only when `Content-Length` has already been enforced by `Bun.serve`'s HTTP parser. */
  readonly socketFramed?: boolean
  /** Coerce `multipart/form-data` into a prototype-safe plain object for schema validation. */
  readonly coerceFormData?: boolean
  /** Maximum fields accepted from a form body. Default: `DEFAULT_MAX_FORM_FIELDS` (`1_000`). */
  readonly maxFormFields?: number
}

export interface FormDataToObjectOptions {
  /** Reject `__proto__`, `constructor`, and `prototype` keys with `400`. Default: `true`. */
  readonly rejectProtoKeys?: boolean
  /** Maximum entries accepted before returning `400`. Default: `DEFAULT_MAX_FORM_FIELDS` (`1_000`). */
  readonly maxFields?: number
}

function formFieldsLimitError(maxFields: number): HyperError {
  return new HyperError({
    status: 400,
    code: "too_many_form_fields",
    message: `Form body exceeds the ${maxFields}-field limit.`,
    why: "Hyper caps form fields by default to prevent memory and CPU exhaustion DoS.",
    fix: "Send fewer fields per request.",
  })
}

/** Collect `FormData` or `URLSearchParams` entries into a prototype-safe, field-capped object. */
export function collectFormEntries<V>(
  entries: { forEach(cb: (value: V, key: string) => void): void },
  opts: FormDataToObjectOptions = {},
): Record<string, V | V[]> {
  const maxFields = opts.maxFields ?? DEFAULT_MAX_FORM_FIELDS
  if (!Number.isInteger(maxFields) || maxFields < 0) {
    throw new RangeError(`maxFields must be a non-negative integer (got ${maxFields}).`)
  }
  const rejectProtoKeys = opts.rejectProtoKeys !== false
  const out: Record<string, V | V[]> = {}
  let count = 0
  entries.forEach((value, key) => {
    count++
    if (count > maxFields) throw formFieldsLimitError(maxFields)
    if (isForbiddenJsonKey(key)) {
      if (rejectProtoKeys) {
        throw new HyperError({
          status: 400,
          code: "prototype_pollution_rejected",
          message: `Forbidden key "${key}" in form body.`,
          why: "Form body contained a forbidden prototype-chain key.",
          fix: "Remove forbidden keys from the form payload.",
        })
      }
      return
    }
    if (Object.hasOwn(out, key)) {
      const prev = out[key]!
      if (Array.isArray(prev)) prev.push(value)
      else out[key] = [prev, value]
    } else {
      out[key] = value
    }
  })
  return out
}

/**
 * Coerce a `FormData` payload into a prototype-safe plain object suitable for Standard Schema
 * validation. Single keys map to their scalar value (`string | File`); repeated keys collect into
 * arrays in submission order. Rejects prototype-chain keys and excessive field counts by default.
 */
export function formDataToObject(
  fd: FormData,
  opts: FormDataToObjectOptions = {},
): Record<string, FormDataEntryValue | FormDataEntryValue[]> {
  return collectFormEntries(fd, opts)
}

function cancelStreamBestEffort(
  target: { cancel(reason?: unknown): Promise<void> },
  reason?: unknown,
): void {
  try {
    void target.cancel(reason).catch(() => {})
  } catch {
    // Best-effort abort: never let a throwing upstream cancel mask 413 or hang callers.
  }
}

async function readBytesCapped(
  req: Request,
  max: number,
  checkHeader: boolean,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!req.body) return new Uint8Array(0)
  if (checkHeader) {
    const cl = req.headers.get("content-length")
    if (cl !== null) {
      const declared = parseStrictContentLength(cl)
      if (declared > max) throw payloadTooLarge(declared, max)
    }
  }

  let first: Uint8Array | null = null
  let chunks: Uint8Array[] | null = null
  let total = 0
  const reader = req.body.getReader()
  let cancelled = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > max) {
        cancelled = true
        cancelStreamBestEffort(reader)
        throw payloadTooLarge(total, max)
      }
      if (first === null) {
        first = value
      } else if (chunks === null) {
        chunks = [first, value]
      } else {
        chunks.push(value)
      }
    }
  } finally {
    if (!cancelled) {
      try {
        reader.releaseLock?.()
      } catch {
        // Ignore if the runtime already released or errored the reader.
      }
    }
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

/** Read a request body as raw bytes, enforcing `maxBytes` across streamed chunks. */
export async function readBytesBody(
  req: Request,
  opts: ReadBodyOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  return readBytesCapped(req, opts.maxBytes ?? DEFAULT_BODY_LIMIT_BYTES, true)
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
          const actual = utf8ByteLength(text)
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
  const ct = rawCt.trim().toLowerCase()
  const semi = ct.indexOf(";")
  const media = (semi < 0 ? ct : ct.slice(0, semi)).trim()
  if (media.startsWith("text/")) return readTextBody(req, opts)
  if (media === "application/x-www-form-urlencoded") {
    return collectFormEntries(new URLSearchParams(await readTextBody(req, opts)), {
      ...(opts.rejectProtoKeys !== undefined && { rejectProtoKeys: opts.rejectProtoKeys }),
      ...(opts.maxFormFields !== undefined && { maxFields: opts.maxFormFields }),
    })
  }
  if (media === "multipart/form-data") {
    const maxFields = opts.maxFormFields ?? DEFAULT_MAX_FORM_FIELDS
    if (!Number.isInteger(maxFields) || maxFields < 0) {
      throw new RangeError(`maxFields must be a non-negative integer (got ${maxFields}).`)
    }
    const bytes = await readBytesBody(req, opts)
    let fd: FormData
    try {
      fd = await new Response(bytes, { headers: { "content-type": rawCt } }).formData()
    } catch (e) {
      throw new HyperError({
        status: 400,
        code: "invalid_form_data",
        message: "Request body is not valid multipart/form-data.",
        fix: "Send a multipart body whose boundary matches the Content-Type header.",
        cause: e,
      })
    }
    if (opts.coerceFormData) {
      return collectFormEntries(fd, {
        ...(opts.rejectProtoKeys !== undefined && { rejectProtoKeys: opts.rejectProtoKeys }),
        maxFields,
      })
    }
    let count = 0
    fd.forEach(() => {
      if (++count > maxFields) throw formFieldsLimitError(maxFields)
    })
    return fd
  }
  return (await readBytesBody(req, opts)).buffer
}

/** Wrap a body stream lazily so it errors with 413 once cumulative bytes exceed `maxBytes`, without pulling chunks until read. */
export function limitBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let total = 0
  let cancelled = false
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= body.getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            try {
              reader.releaseLock()
            } catch {
              // Ignore if the stream already closed or released the lock.
            }
            controller.close()
            return
          }
          if (value === undefined || value.byteLength === 0) continue
          total += value.byteLength
          if (total > maxBytes) {
            const err = payloadTooLarge(total, maxBytes)
            cancelled = true
            cancelStreamBestEffort(reader, err)
            controller.error(err)
            return
          }
          controller.enqueue(value)
          return
        }
      },
      cancel(reason) {
        if (cancelled) return
        cancelled = true
        cancelStreamBestEffort(reader ?? body, reason)
      },
    },
    { highWaterMark: 0 },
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

/**
 * Construct a derived `Request` (overriding URL, headers, and/or streaming body) safely
 * across Bun, Node.js (both native `Request` and lazy `node.serve()` requests), and Web
 * Standards runtimes while preserving Hyper's per-request bindings, deferred tracker,
 * `invoke()` context overrides, and verified `clientIp()`.
 */
export function deriveRequest(req: Request, opts: DeriveRequestOptions = {}): Request {
  const derived = makeDerivedRequest(req, opts)
  inheritBodyContext(req, derived)
  const ip = clientIp(req)
  if (ip !== null) setClientIp(derived, ip)
  return derived
}

function limitRawRequest(req: Request, maxBytes: number): Request {
  const declared = req.headers.get("content-length")
  if (declared !== null) {
    const parsed = parseStrictContentLength(declared)
    if (parsed > maxBytes) throw payloadTooLarge(parsed, maxBytes)
  }
  if (req.body === null) return req
  return deriveRequest(req, { body: limitBody(req.body, maxBytes) })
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
  onIctx?: (ictx: RequestContext) => void,
): Response | Promise<Response> {
  let ictx: RequestContext | undefined
  try {
    if (res.issues) {
      return handleErrorSync(
        new SchemaValidationError(res.issues, cr.validationErrorStatus),
        https,
        rt,
        false,
        req,
        undefined,
        cr.headers,
      )
    }
    ictx = new RequestContext(req, params, staticCtx, res.value)
    onIctx?.(ictx)
    return finishOutput(cr.handler(ictx), https, rt, cr, req, ictx, false)
  } catch (e) {
    return handleErrorSync(e, https, rt, false, req, ictx, cr.headers)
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
  onIctx?: (ictx: RequestContext) => void,
): Response | Promise<Response> {
  let ictx: RequestContext | undefined
  try {
    validateParsedJson(parsed, bodyBytes, rt.maxJsonDepth, rt.rejectProtoKeys)
    if (bodyStandard !== null) {
      const r = bodyStandard.validate(parsed)
      if (isThenable<StandardSchemaV1Result<unknown>>(r)) {
        return Promise.resolve(r).then(
          (res) => finishValidatedBody(res, cr, params, req, https, rt, staticCtx, onIctx),
          (e) => handleErrorSync(e, https, rt, false, req, undefined, cr.headers),
        )
      }
      return finishValidatedBody(r, cr, params, req, https, rt, staticCtx, onIctx)
    }
    ictx = new RequestContext(req, params, staticCtx, parsed)
    onIctx?.(ictx)
    return finishOutput(cr.handler(ictx), https, rt, cr, req, ictx, false)
  } catch (e) {
    return handleErrorSync(e, https, rt, false, req, ictx, cr.headers)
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
  if (ct !== null && !isJsonType(ct)) return null
  const limit = cr.bodyLimitBytes
  const clHeader = h.get("content-length")
  let cl = -1
  if (clHeader !== null) {
    cl = parseStrictContentLength(clHeader)
    if (cl > limit) {
      return handleErrorSync(
        payloadTooLarge(cl, limit),
        https,
        rt,
        false,
        req,
        undefined,
        cr.headers,
      )
    }
  }
  const bodyStandard = cr.bodyStandard
  const timeoutMs = cr.timeoutMs
  let activeIctx: RequestContext | undefined
  const setActive =
    timeoutMs > 0
      ? (ictx: RequestContext): void => {
          activeIctx = ictx
        }
      : undefined

  if (socketFramed) {
    if (ct === null || cl <= 0) return null
    const onParsed = (parsed: unknown): Response | Promise<Response> =>
      handleParsedJsonPost(
        parsed,
        cl,
        cr,
        params,
        req,
        https,
        rt,
        staticCtx,
        bodyStandard,
        setActive,
      )
    const onErr = (err: unknown): Response =>
      handleErrorSync(mapJsonReadError(err), https, rt, false, req, undefined, cr.headers)
    const p = req.json().then(onParsed, onErr)
    return timeoutMs > 0
      ? settle(p, timeoutMs, identityResponse, (e) =>
          handleErrorSync(e, https, rt, false, req, activeIctx, cr.headers),
        )
      : p
  }

  // Unframed `app.fetch()` may omit `Content-Length` or carry a spoofed one on a `ReadableStream`;
  // stream through `readBytesCapped` so RAM usage is always capped at `limit`.
  const onBytes = (bytes: Uint8Array<ArrayBuffer>): Response | Promise<Response> => {
    const text = bytes.byteLength === 0 ? "" : decodeUtf8(bytes)
    if (text === "") {
      return handleParsedJsonPost(
        undefined,
        0,
        cr,
        params,
        req,
        https,
        rt,
        staticCtx,
        bodyStandard,
        setActive,
      )
    }
    if (rt.maxJsonDepth > 0 && text.length > rt.maxJsonDepth * 2) {
      try {
        assertJsonDepthText(text, rt.maxJsonDepth)
      } catch (e) {
        return handleErrorSync(e, https, rt, false, req, undefined, cr.headers)
      }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (e) {
      return handleErrorSync(invalidJsonError(e), https, rt, false, req, undefined, cr.headers)
    }
    // Depth was already validated on `text` above; pass `0` so only proto-key check runs.
    return handleParsedJsonPost(
      parsed,
      0,
      cr,
      params,
      req,
      https,
      rt,
      staticCtx,
      bodyStandard,
      setActive,
    )
  }
  const onErr = (err: unknown): Response =>
    handleErrorSync(mapJsonReadError(err), https, rt, false, req, undefined, cr.headers)
  const p = readBytesCapped(req, limit, false).then(onBytes, onErr)
  return timeoutMs > 0
    ? settle(p, timeoutMs, identityResponse, (e) =>
        handleErrorSync(e, https, rt, false, req, activeIctx, cr.headers),
      )
    : p
}

interface JsonPostErrorResponders {
  readonly badHttp: (err: unknown) => Response
  readonly badHttps: (err: unknown) => Response
  readonly mapBodyErr: (err: unknown) => Response
}

let jsonPostResponders: WeakMap<RuntimeConfig, JsonPostErrorResponders> | undefined

function getJsonPostResponders(rt: RuntimeConfig): JsonPostErrorResponders {
  const map = (jsonPostResponders ??= new WeakMap())
  let cached = map.get(rt)
  if (cached === undefined) {
    cached = {
      badHttp: (err: unknown): Response => handleErrorSync(mapJsonReadError(err), false, rt),
      badHttps: (err: unknown): Response => handleErrorSync(mapJsonReadError(err), true, rt),
      mapBodyErr: (e: unknown): Response =>
        handleErrorSync(
          e instanceof PrototypePollutionError ? protoToHyperError(e) : e,
          false,
          rt,
          false,
        ),
    }
    map.set(rt, cached)
  }
  return cached
}

/**
 * Pure-input Bun native JSON POST/PUT/PATCH fast path for `({ body }) => ...` and
 * `({ params, body }) => ...` handlers: skips `RequestContext` and, for body-only
 * routes, pre-allocates stateless `.then()` continuations at boot time.
 */
function compilePureJsonPost(
  cr: PreparedRoute,
  rt: RuntimeConfig,
  bodyStandard: StandardSchemaV1Props<unknown, unknown> | null,
  isParam: boolean,
  shape: number,
  warmBooted: BootedState,
  textInitHttp: ResponseInit | undefined,
  jsonInitHttp: ResponseInit | undefined,
  badHttp: (err: unknown) => Response,
  mapBodyErr: (err: unknown) => Response,
  dispatchWithScope: (
    cr: PreparedRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
    socketFramed?: boolean,
  ) => Response | Promise<Response>,
): BunRouteHandler {
  const limit = cr.bodyLimitBytes
  const maxDepth = rt.maxJsonDepth
  const rejectProto = rt.rejectProtoKeys
  const useHeaders = rt.useHeaders
  const shallowMax = maxDepth > 0 ? maxDepth * 2 : Number.MAX_SAFE_INTEGER
  const callBody = cr.handler as (input: PureHandlerInput) => HandlerReturn | Promise<HandlerReturn>
  const includeParams = (shape & HANDLER_PARAMS) !== 0
  const needParams = isParam && includeParams

  const emitPure = (
    body: unknown,
    params: Record<string, string>,
  ): Response | Promise<Response> => {
    const out = callBody(includeParams ? { params, body } : { body })
    if (out !== null && typeof out === "object" && isPlainJsonValue(out)) {
      return useHeaders ? Response.json(out, jsonInitHttp) : Response.json(out)
    }
    if (typeof out === "string") {
      return useHeaders ? new Response(out, textInitHttp) : new Response(out)
    }
    return finishOutput(out, false, rt, cr)
  }

  const runValidatedBody = (
    parsed: unknown,
    checkDepth: boolean,
    params: Record<string, string>,
  ): Response | Promise<Response> => {
    try {
      if (checkDepth) assertSafeJson(parsed, maxDepth, rejectProto)
      else if (rejectProto) assertNoProtoKeys(parsed)
      if (bodyStandard === null) return emitPure(parsed, params)
      const r = bodyStandard.validate(parsed)
      if (isThenable<StandardSchemaV1Result<unknown>>(r)) {
        return Promise.resolve(r).then((res) => {
          try {
            if (res.issues) {
              return handleErrorSync(
                new SchemaValidationError(res.issues, cr.validationErrorStatus),
                false,
                rt,
                false,
              )
            }
            return emitPure(res.value, params)
          } catch (e) {
            return mapBodyErr(e)
          }
        }, mapBodyErr)
      }
      if (r.issues) {
        return handleErrorSync(
          new SchemaValidationError(r.issues, cr.validationErrorStatus),
          false,
          rt,
          false,
        )
      }
      return emitPure(r.value, params)
    } catch (e) {
      return mapBodyErr(e)
    }
  }

  // Dedicated zero-indirection continuation for the common unvalidated `({ body }) => ...` path.
  const onShallowBody =
    bodyStandard === null && !includeParams
      ? (parsed: unknown): Response | Promise<Response> => {
          try {
            if (rejectProto) assertNoProtoKeys(parsed)
            const out = callBody({ body: parsed })
            if (out !== null && typeof out === "object" && isPlainJsonValue(out)) {
              return useHeaders ? Response.json(out, jsonInitHttp) : Response.json(out)
            }
            if (typeof out === "string") {
              return useHeaders ? new Response(out, textInitHttp) : new Response(out)
            }
            return finishOutput(out, false, rt, cr)
          } catch (e) {
            return mapBodyErr(e)
          }
        }
      : (parsed: unknown): Response | Promise<Response> =>
          runValidatedBody(parsed, false, EMPTY_PARAMS)
  const onDeepBody = (parsed: unknown): Response | Promise<Response> =>
    runValidatedBody(parsed, true, EMPTY_PARAMS)

  if (!needParams) {
    return (req: Request): Response | Promise<Response> => {
      const h = req.headers
      const ct = h.get("content-type")
      const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
      if (clHeader === null) {
        const params = isParam
          ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS)
          : EMPTY_PARAMS
        return dispatchWithScope(cr, params, req, false, warmBooted, true)
      }
      const cl = parseStrictContentLength(clHeader)
      if (cl <= 0) {
        const params = isParam
          ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS)
          : EMPTY_PARAMS
        return dispatchWithScope(cr, params, req, false, warmBooted, true)
      }
      if (cl > limit) return handleErrorSync(payloadTooLarge(cl, limit), false, rt, false, req)
      return req.json().then(cl <= shallowMax ? onShallowBody : onDeepBody, badHttp)
    }
  }

  return (req: Request): Response | Promise<Response> => {
    const h = req.headers
    const ct = h.get("content-type")
    const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
    const params = (req as BunRequestWithParams).params ?? EMPTY_PARAMS
    if (clHeader === null) return dispatchWithScope(cr, params, req, false, warmBooted, true)
    const cl = parseStrictContentLength(clHeader)
    if (cl <= 0) return dispatchWithScope(cr, params, req, false, warmBooted, true)
    if (cl > limit) return handleErrorSync(payloadTooLarge(cl, limit), false, rt, false, req)
    const checkDepth = cl > shallowMax
    return req
      .json()
      .then((parsed: unknown) => runValidatedBody(parsed, checkDepth, params), badHttp)
  }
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
  const textInitHttp = useHeaders ? initSecureText200(false) : undefined
  const jsonInitHttp = useHeaders ? initSecureJson200(false) : undefined
  const { badHttp, badHttps, mapBodyErr } = getJsonPostResponders(rt)

  // Check the zero-RequestContext fast path BEFORE allocating invokeDirect/runParsed closures.
  if (warmBooted !== null && !rt.checkUrl && timeoutMs === 0 && noRouteHeaders) {
    const shape = classifyHandler(fn)
    if (shape === HANDLER_BODY || shape === (HANDLER_PARAMS | HANDLER_BODY)) {
      return compilePureJsonPost(
        cr,
        rt,
        bodyStandard,
        isParam,
        shape,
        warmBooted,
        textInitHttp,
        jsonInitHttp,
        badHttp,
        mapBodyErr,
        dispatchWithScope,
      )
    }
  }

  const routeHeaders = cr.headers
  const routeBadHttp = noRouteHeaders
    ? badHttp
    : (err: unknown): Response =>
        handleErrorSync(mapJsonReadError(err), false, rt, false, undefined, undefined, routeHeaders)
  const routeBadHttps = noRouteHeaders
    ? badHttps
    : (err: unknown): Response =>
        handleErrorSync(mapJsonReadError(err), true, rt, false, undefined, undefined, routeHeaders)

  const invokeDirect = (
    body: unknown,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    staticCtx: AppContext,
    onIctx?: (ictx: RequestContext) => void,
  ): Response | Promise<Response> => {
    let ictx: RequestContext | undefined
    try {
      ictx = new RequestContext(req, params, staticCtx, body)
      onIctx?.(ictx)
      const out = fn(ictx)
      if (noRouteHeaders && !ictx.hasPendingWork) {
        if (typeof out === "string") {
          ictx.flushDeferred()
          return useHeaders
            ? new Response(out, https && emitHstsPossible ? initSecureText200(true) : textInitHttp)
            : new Response(out)
        }
        if (out !== null && typeof out === "object" && isPlainJsonValue(out)) {
          ictx.flushDeferred()
          return useHeaders
            ? Response.json(out, https && emitHstsPossible ? initSecureJson200(true) : jsonInitHttp)
            : Response.json(out)
        }
      }
      return finishOutput(out, https, rt, cr, req, ictx, false)
    } catch (e) {
      return handleErrorSync(e, https, rt, false, req, ictx, routeHeaders)
    }
  }

  const runParsed = (
    parsed: unknown,
    cl: number,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    staticCtx: AppContext,
    onIctx?: (ictx: RequestContext) => void,
  ): Response | Promise<Response> => {
    try {
      validateParsedJson(parsed, cl, maxDepth, rejectProto)
      if (bodyStandard !== null) {
        const r = bodyStandard.validate(parsed)
        if (isThenable<StandardSchemaV1Result<unknown>>(r)) {
          return Promise.resolve(r).then(
            (res) => {
              try {
                if (res.issues) {
                  return handleErrorSync(
                    new SchemaValidationError(res.issues, cr.validationErrorStatus),
                    https,
                    rt,
                    false,
                    req,
                    undefined,
                    routeHeaders,
                  )
                }
                return invokeDirect(res.value, params, req, https, staticCtx, onIctx)
              } catch (e) {
                return handleErrorSync(e, https, rt, false, req, undefined, routeHeaders)
              }
            },
            (e) => handleErrorSync(e, https, rt, false, req, undefined, routeHeaders),
          )
        }
        if (r.issues) {
          return handleErrorSync(
            new SchemaValidationError(r.issues, cr.validationErrorStatus),
            https,
            rt,
            false,
            req,
            undefined,
            routeHeaders,
          )
        }
        return invokeDirect(r.value, params, req, https, staticCtx, onIctx)
      }
      return invokeDirect(parsed, params, req, https, staticCtx, onIctx)
    } catch (e) {
      return handleErrorSync(e, https, rt, false, req, undefined, routeHeaders)
    }
  }

  if (warmBooted !== null && !rt.checkUrl && timeoutMs === 0) {
    const staticCtx = warmBooted.staticCtx
    return (req: Request, server?: unknown): Response | Promise<Response> => {
      if (server !== currentIpServer && server !== undefined) trackServer(server)
      const h = req.headers
      const ct = h.get("content-type")
      const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
      const params = isParam ? ((req as BunRequestWithParams).params ?? EMPTY_PARAMS) : EMPTY_PARAMS
      if (clHeader === null) return dispatchWithScope(cr, params, req, false, warmBooted, true)
      const cl = parseStrictContentLength(clHeader)
      if (cl <= 0) return dispatchWithScope(cr, params, req, false, warmBooted, true)
      if (cl > limit) {
        return handleErrorSync(
          payloadTooLarge(cl, limit),
          false,
          rt,
          false,
          req,
          undefined,
          routeHeaders,
        )
      }
      return req
        .json()
        .then(
          (parsed: unknown) => runParsed(parsed, cl, params, req, false, staticCtx),
          routeBadHttp,
        )
    }
  }

  let cachedBooted = warmBooted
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
    let booted = cachedBooted
    if (booted === null) {
      booted = getBooted()
      if (booted === null) {
        return bootForRequest(req, https, (b) => dispatchWithScope(cr, params, req, https, b, true))
      }
      if (booted.wrapScope === undefined) cachedBooted = booted
    }
    if (booted.wrapScope !== undefined) {
      return dispatchWithScope(cr, params, req, https, booted, true)
    }
    const ct = h.get("content-type")
    const clHeader = ct !== null && isJsonType(ct) ? h.get("content-length") : null
    if (clHeader === null) return dispatchWithScope(cr, params, req, https, booted, true)
    const cl = parseStrictContentLength(clHeader)
    if (cl <= 0) return dispatchWithScope(cr, params, req, https, booted, true)
    if (cl > limit) {
      return handleErrorSync(
        payloadTooLarge(cl, limit),
        https,
        rt,
        false,
        req,
        undefined,
        routeHeaders,
      )
    }

    const staticCtx = booted.staticCtx
    if (timeoutMs <= 0) {
      return req
        .json()
        .then(
          (parsed: unknown) => runParsed(parsed, cl, params, req, https, staticCtx),
          https ? routeBadHttps : routeBadHttp,
        )
    }
    let activeIctx: RequestContext | undefined
    const setActive = (ictx: RequestContext): void => {
      activeIctx = ictx
    }
    const p = req
      .json()
      .then(
        (parsed: unknown) => runParsed(parsed, cl, params, req, https, staticCtx, setActive),
        https ? routeBadHttps : routeBadHttp,
      )
    return settle(p, timeoutMs, identityResponse, (e) =>
      handleErrorSync(e, https, rt, false, req, activeIctx, routeHeaders),
    )
  }
}

function invokeLifecycleBody(
  cr: PreparedRoute,
  params: Record<string, string>,
  req: Request,
  ctx: AppContext,
  body: unknown,
  onDone: (ictx: RequestContext, out: HandlerReturn) => Response | Promise<Response>,
  onError: (err: unknown, ictx?: RequestContext) => Response | Promise<Response>,
  onIctx?: (ictx: RequestContext) => void,
  ctxOwned = false,
): Response | Promise<Response> {
  let ictx: RequestContext | undefined
  try {
    ictx = new RequestContext(req, params, ctx, body, ctxOwned ? ctx : undefined)
    onIctx?.(ictx)
    const out = cr.handler(ictx)
    if (!isThenable<HandlerReturn>(out)) return onDone(ictx, out)
    const captured = ictx
    return Promise.resolve(out).then(
      (v) => onDone(captured, v),
      (e) => onError(e, captured),
    )
  } catch (e) {
    return onError(e, ictx)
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
  onError: (err: unknown, ictx?: RequestContext) => Response | Promise<Response>,
  ctxOwned = false,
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
  const timeoutMs = cr.timeoutMs
  let activeIctx: RequestContext | undefined
  const setActive =
    timeoutMs > 0
      ? (ictx: RequestContext): void => {
          activeIctx = ictx
        }
      : undefined

  const onParsed = (parsed: unknown): Response | Promise<Response> => {
    try {
      validateParsedJson(parsed, cl, rt.maxJsonDepth, rt.rejectProtoKeys)
      if (bodyStandard === null) {
        return invokeLifecycleBody(
          cr,
          params,
          req,
          ctx,
          parsed,
          onDone,
          onError,
          setActive,
          ctxOwned,
        )
      }
      const v = bodyStandard.validate(parsed)
      if (isThenable<StandardSchemaV1Result<unknown>>(v)) {
        return Promise.resolve(v).then((res) => {
          try {
            return res.issues
              ? onError(new SchemaValidationError(res.issues, cr.validationErrorStatus))
              : invokeLifecycleBody(
                  cr,
                  params,
                  req,
                  ctx,
                  res.value,
                  onDone,
                  onError,
                  setActive,
                  ctxOwned,
                )
          } catch (e) {
            return onError(e)
          }
        }, onError)
      }
      return v.issues
        ? onError(new SchemaValidationError(v.issues, cr.validationErrorStatus))
        : invokeLifecycleBody(cr, params, req, ctx, v.value, onDone, onError, setActive, ctxOwned)
    } catch (e) {
      return onError(e)
    }
  }
  const onReadErr = (err: unknown): Response | Promise<Response> => onError(mapJsonReadError(err))
  const p = req.json().then(onParsed, onReadErr)
  return timeoutMs > 0 ? settle(p, timeoutMs, identityResponse, (e) => onError(e, activeIctx)) : p
}

/** Body-parsing capability attached by body-bearing verbs so GET-only apps tree-shake `request.ts`. */
export const BODY_RUNTIME: BodyRuntime = {
  parseBody: parseBodyForRuntime,
  limitReq: limitRawRequest,
  fastJsonPost,
  lifecycleJsonPost,
  compileJsonPost,
} satisfies BodyRuntime
