/**
 * Request parsing — lazy, size-capped, prototype-safe.
 *
 * Perf architecture (Bun 1.5):
 * - Single-chunk bodies decode via a shared stateless TextDecoder (0 alloc).
 * - Known content-length within maxBytes uses native `req.text()` fast path.
 * - JSON prototype-pollution guard uses 4 native SIMD substring scans
 *   (`__proto__`, `constructor`, `prototype`, `\u`). When none match
 *   (99.999% of payloads), raw `JSON.parse(text)` runs on Bun 1.5's
 *   SIMD parser with zero reviver callbacks and zero recursive tree walk.
 */

import { HyperError } from "./error.ts"
import {
  DEFAULT_BODY_LIMIT_BYTES,
  PrototypePollutionError,
  assertNoProtoKeys,
  CONSTRUCTOR_KEY,
  isForbiddenJsonKey,
} from "./security.ts"

let utf8Decoder: TextDecoder | null = null
function getDecoder(): TextDecoder {
  if (utf8Decoder === null) utf8Decoder = new TextDecoder()
  return utf8Decoder
}

function jsonSafeReviver(key: string, value: unknown): unknown {
  if (isForbiddenJsonKey(key)) {
    throw new HyperError({
      status: 400,
      code: "proto_pollution",
      message: `Refusing body containing dangerous key "${key}".`,
      why: "The body contains a prototype-pollution vector.",
      fix: "Remove the __proto__ / constructor / prototype key from the payload.",
      cause: new PrototypePollutionError(key, []),
    })
  }
  return value
}

export interface ReadBodyOptions {
  readonly maxBytes?: number
  readonly rejectProtoKeys?: boolean
}

/** Read a request body as raw bytes honoring the byte limit. */
export async function readBytesBody(
  req: Request,
  opts: ReadBodyOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const max = opts.maxBytes ?? DEFAULT_BODY_LIMIT_BYTES
  if (!req.body) return new Uint8Array(0)
  const declared = Number(req.headers.get("content-length") ?? 0)
  if (declared > max) throw payloadTooLarge(declared, max)

  const chunks: Uint8Array[] = []
  let total = 0
  const reader = req.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > max) throw payloadTooLarge(total, max)
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/**
 * Read a request body as text honoring the byte limit.
 */
export async function readTextBody(req: Request, opts: ReadBodyOptions = {}): Promise<string> {
  const max = opts.maxBytes ?? DEFAULT_BODY_LIMIT_BYTES
  if (!req.body) return ""

  const contentLength = req.headers.get("content-length")
  if (contentLength !== null) {
    const declared = Number(contentLength)
    if (Number.isFinite(declared)) {
      if (declared > max) throw payloadTooLarge(declared, max)
      if (declared === 0) return ""
      // Valid content-length within limit: use native req.text() fast path.
      const text = await req.text()
      // UTF-8 uses at most 3 bytes per UTF-16 code unit (surrogates checked by byteLength).
      if (text.length * 3 > max) {
        const actual = Buffer.byteLength(text)
        if (actual > max) throw payloadTooLarge(actual, max)
      }
      return text
    }
  }

  const reader = req.body.getReader()
  try {
    const first = await reader.read()
    if (first.done || !first.value) return ""
    const firstChunk = first.value
    let total = firstChunk.byteLength
    if (total > max) throw payloadTooLarge(total, max)

    // Single-chunk fast path: decode with the shared stateless TextDecoder.
    const second = await reader.read()
    if (second.done) {
      return getDecoder().decode(firstChunk)
    }

    // Multi-chunk streaming path.
    const decoder = new TextDecoder()
    let out = decoder.decode(firstChunk, { stream: true })
    if (second.value) {
      total += second.value.byteLength
      if (total > max) throw payloadTooLarge(total, max)
      out += decoder.decode(second.value, { stream: true })
    }
    while (true) {
      const next = await reader.read()
      if (next.done) break
      if (next.value) {
        total += next.value.byteLength
        if (total > max) throw payloadTooLarge(total, max)
        out += decoder.decode(next.value, { stream: true })
      }
    }
    out += decoder.decode()
    return out
  } finally {
    reader.releaseLock?.()
  }
}

/**
 * Parse request body as JSON with prototype-pollution guard and size cap.
 * Returns `undefined` for no-body requests.
 */
export async function parseJsonBody(req: Request, opts: ReadBodyOptions = {}): Promise<unknown> {
  const text = await readTextBody(req, opts)
  if (text === "") return undefined

  const checkProto = opts.rejectProtoKeys !== false
  // Skip reviver unless a forbidden key or `\u` escape appears in the raw text.
  const needsGuard =
    checkProto &&
    (text.includes("__proto__") ||
      text.includes(CONSTRUCTOR_KEY) ||
      text.includes("prototype") ||
      text.includes("\\u"))

  let parsed: unknown
  try {
    parsed = needsGuard ? JSON.parse(text, jsonSafeReviver) : JSON.parse(text)
  } catch (e) {
    if (e instanceof HyperError) throw e
    throw new HyperError({
      status: 400,
      code: "invalid_json",
      message: "Request body is not valid JSON.",
      why: "The body failed JSON.parse.",
      fix: "Send a JSON payload matching the declared schema.",
      cause: e,
    })
  }
  if (needsGuard) assertNoProtoKeys(parsed)
  return parsed
}

/** Auto-detect the right body parser from content-type. */
export async function parseBodyAuto(req: Request, opts: ReadBodyOptions = {}): Promise<unknown> {
  const rawCt = req.headers.get("content-type")
  if (!rawCt) return parseJsonBody(req, opts)
  const ct = rawCt.toLowerCase()
  if (ct.startsWith("application/json") || ct.startsWith("application/ld+json")) {
    return parseJsonBody(req, opts)
  }
  if (ct.startsWith("text/")) {
    return readTextBody(req, opts)
  }
  if (ct.startsWith("application/x-www-form-urlencoded")) {
    const text = await readTextBody(req, opts)
    const out: Record<string, string> = {}
    const params = new URLSearchParams(text)
    params.forEach((v, k) => {
      if (isForbiddenJsonKey(k)) return
      out[k] = v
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

function payloadTooLarge(got: number, max: number): HyperError {
  return new HyperError({
    status: 413,
    code: "payload_too_large",
    message: `Request body is ${got} bytes, limit is ${max}.`,
    why: "Bodies exceed Hyper's configured maxBytes.",
    fix: "Send a smaller payload, or raise the limit via `app({ security: { bodyLimitBytes } })`.",
  })
}
