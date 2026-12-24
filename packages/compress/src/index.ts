/**
 * @hyper/compress — content-negotiated zstd / brotli / gzip compression.
 *
 * Wired as middleware (not a plugin) because we need to return a new
 * Response. Inspect the handler's response, negotiate the encoding
 * (zstd → br → gzip), and compress in a single sync pass using Bun 1.5's
 * native Rust zstd / node:zlib brotli / gzip. A body that is still being produced is
 * compressed chunk by chunk instead, and each chunk is sent on right away.
 *
 * Defaults follow the "safe-by-default" philosophy:
 *   - Only compress text/*, application/json, javascript, xml, svg, wasm.
 *     No images/video/audio.
 *   - Skip responses smaller than 1 KB (overhead dominates).
 *   - Skip event streams, partial (206) responses, and `Cache-Control: no-transform`.
 *   - Always set `Vary: Accept-Encoding` when we might compress.
 */

import { Readable, pipeline } from "node:stream"
import {
  brotliCompressSync,
  createBrotliCompress,
  createGzip,
  createZstdCompress,
  gzipSync,
  constants as zlibConstants,
  zstdCompressSync,
} from "node:zlib"
import {
  type HandlerReturn,
  type Middleware,
  acceptsEncoding,
  coerce,
  isThenable,
  tagMiddleware,
} from "@hyper/core"

export interface CompressConfig {
  readonly threshold?: number
  /** Enable zstd compression (preferred when client sends `Accept-Encoding: zstd`). Default: true. */
  readonly zstd?: boolean
  readonly brotli?: boolean
  readonly types?: readonly string[]
  readonly level?: {
    readonly zstd?: number
    readonly gzip?: number
    readonly brotli?: number
  }
}

const DEFAULT_TYPES: readonly string[] = Object.freeze([
  "text/",
  "application/json",
  "application/ld+json",
  "application/javascript",
  "application/xml",
  "image/svg+xml",
  "application/wasm",
  "application/manifest+json",
])

function isCompressibleType(ct: string, types: readonly string[]): boolean {
  for (let i = 0; i < types.length; i++) {
    if (ct.startsWith(types[i]!)) return true
  }
  return false
}

const hasBunZstd =
  typeof Bun !== "undefined" &&
  typeof (Bun as unknown as { zstdCompressSync?: unknown }).zstdCompressSync === "function"

function appendVaryAcceptEncoding(res: Response): Response {
  try {
    res.headers.append("vary", "Accept-Encoding")
    return res
  } catch {
    const hh = new Headers(res.headers)
    hh.append("vary", "Accept-Encoding")
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: hh,
    })
  }
}

const ASYNC_ITER: typeof Symbol.asyncIterator = Symbol.asyncIterator
const OBJECT_PROTO: object = Object.prototype
let utf8Encoder: TextEncoder | null = null
function encodeUtf8(s: string): Uint8Array<ArrayBuffer> {
  if (utf8Encoder === null) utf8Encoder = new TextEncoder()
  return utf8Encoder.encode(s) as Uint8Array<ArrayBuffer>
}

function isPlainJsonValue(v: unknown): boolean {
  if (v === null || typeof v !== "object") return false
  if (Array.isArray(v)) return true
  if (Object.getPrototypeOf(v) !== OBJECT_PROTO) return false
  const o = v as { stream?: unknown; [ASYNC_ITER]?: unknown }
  return o.stream === undefined && o[ASYNC_ITER] === undefined
}

/** A body that wasn't complete when it was first read. */
interface UnfinishedBody {
  readonly reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>
  readonly first: Uint8Array<ArrayBuffer>
  readonly second: ReturnType<ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>["read"]>
}

/** The whole body if it's already in memory. Otherwise what's needed to read the rest. */
async function readWhole(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
): Promise<Uint8Array<ArrayBuffer> | UnfinishedBody> {
  const reader = body.getReader()
  const { value: first, done } = await reader.read()
  if (done) return new Uint8Array(0)
  const second = reader.read()
  // Handled where it's awaited, which may be later.
  second.catch(() => {})
  const next = await Promise.race([second, new Promise<null>((r) => setImmediate(r, null))])
  return next?.done === true ? first : { reader, first, second }
}

async function* chunksOf({ reader, first, second }: UnfinishedBody): AsyncGenerator<Uint8Array> {
  yield first
  let step = await second
  while (!step.done) {
    yield step.value
    step = await reader.read()
  }
}

/** `length` is `null` when it isn't known yet. */
function encodedHeaders(res: Response, enc: string, length: number | null): Headers {
  const headers = new Headers(res.headers)
  headers.set("content-encoding", enc)
  if (length === null) headers.delete("content-length")
  else headers.set("content-length", length.toString())
  headers.append("vary", "Accept-Encoding")
  // A strong ETag promises identical bytes, which no longer holds.
  const etag = headers.get("etag")
  if (etag !== null && !etag.startsWith("W/")) headers.set("etag", `W/${etag}`)
  return headers
}

export function compress(config: CompressConfig = {}): Middleware {
  const threshold = config.threshold ?? 1024
  const preferZstd = config.zstd ?? true
  const preferBrotli = config.brotli ?? true
  const types = config.types ? [...DEFAULT_TYPES, ...config.types] : DEFAULT_TYPES
  const canCompressText = isCompressibleType("text/plain", types)
  const canCompressJson = isCompressibleType("application/json", types)
  const zstdLevel = config.level?.zstd ?? 3
  const zstdOpts = {
    params: { [zlibConstants.ZSTD_c_compressionLevel]: zstdLevel },
  }
  const bunZstdOpts = { level: zstdLevel }
  const brOpts = {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: config.level?.brotli ?? 5 },
  }
  const gzipOpts = { level: config.level?.gzip ?? 6 }

  const encodeBytes = (body: Uint8Array, enc: "zstd" | "br" | "gzip"): Uint8Array<ArrayBuffer> => {
    if (enc === "zstd") {
      return (
        hasBunZstd
          ? (
              Bun as unknown as {
                zstdCompressSync: (data: Uint8Array, opts: { level: number }) => Uint8Array
              }
            ).zstdCompressSync(body, bunZstdOpts)
          : zstdCompressSync(body, zstdOpts)
      ) as Uint8Array<ArrayBuffer>
    }
    return (
      enc === "br" ? brotliCompressSync(body, brOpts) : gzipSync(body, gzipOpts)
    ) as Uint8Array<ArrayBuffer>
  }

  const encodeStream = (source: UnfinishedBody, enc: "zstd" | "br" | "gzip"): ReadableStream => {
    // Flushing after every write keeps a chunk from waiting for the next one.
    const encoder =
      enc === "zstd"
        ? createZstdCompress({ ...zstdOpts, flush: zlibConstants.ZSTD_e_flush })
        : enc === "br"
          ? createBrotliCompress({ ...brOpts, flush: zlibConstants.BROTLI_OPERATION_FLUSH })
          : createGzip({ ...gzipOpts, flush: zlibConstants.Z_SYNC_FLUSH })
    // Also runs when the client leaves, so the handler's stream stops too.
    encoder.once("close", () => void source.reader.cancel().catch(() => {}))
    // Errors reach the client through `encoder`.
    pipeline(Readable.from(chunksOf(source), { highWaterMark: 1 }), encoder, () => {})
    return Readable.toWeb(encoder) as unknown as ReadableStream
  }

  const compressRawString = (
    payload: string,
    contentType: string,
    enc: "zstd" | "br" | "gzip",
  ): Response => {
    // Fast ASCII upper-bound check: if worst-case UTF-8 size < threshold, skip encoding entirely.
    if (payload.length * 3 < threshold) {
      return new Response(payload, {
        headers: { "content-type": contentType, vary: "Accept-Encoding" },
      })
    }
    const body = encodeUtf8(payload)
    if (body.byteLength < threshold) {
      return new Response(body, {
        headers: { "content-type": contentType, vary: "Accept-Encoding" },
      })
    }
    const encoded = encodeBytes(body, enc)
    return new Response(encoded, {
      headers: {
        "content-type": contentType,
        "content-encoding": enc,
        "content-length": encoded.byteLength.toString(),
        vary: "Accept-Encoding",
      },
    })
  }

  const finishValue = (
    value: HandlerReturn,
    enc: "zstd" | "br" | "gzip",
  ): Response | Promise<Response> => {
    if (typeof value === "string") {
      return canCompressText
        ? compressRawString(value, "text/plain; charset=utf-8", enc)
        : coerce(value)
    }
    if (isPlainJsonValue(value)) {
      return canCompressJson
        ? compressRawString(JSON.stringify(value), "application/json; charset=utf-8", enc)
        : coerce(value)
    }
    return finishCompress(value instanceof Response ? value : coerce(value), enc)
  }

  const finishCompress = (
    res: Response,
    enc: "zstd" | "br" | "gzip",
  ): Response | Promise<Response> => {
    if (res.body === null || res.status === 206 || res.headers.has("content-encoding")) return res
    if (res.headers.get("cache-control")?.toLowerCase().includes("no-transform")) return res
    const rawCt = res.headers.get("content-type")
    if (!rawCt || !isCompressibleType(rawCt.toLowerCase(), types)) return res
    if (rawCt.toLowerCase().startsWith("text/event-stream")) return res

    // Sync zero-copy bypass when Content-Length is known and below threshold.
    const clHeader = res.headers.get("content-length")
    if (clHeader !== null) {
      const cl = +clHeader
      if (cl >= 0 && cl < threshold) {
        return appendVaryAcceptEncoding(res)
      }
    }

    return readWhole(res.body).then((read) => {
      if (!(read instanceof Uint8Array)) {
        return new Response(encodeStream(read, enc), {
          status: res.status,
          statusText: res.statusText,
          headers: encodedHeaders(res, enc, null),
        })
      }
      const body = read
      // Always signal negotiation even if we don't compress.
      if (body.byteLength < threshold) {
        const hh = new Headers(res.headers)
        hh.append("vary", "Accept-Encoding")
        return new Response(body, {
          status: res.status,
          statusText: res.statusText,
          headers: hh,
        })
      }

      const encoded = encodeBytes(body, enc)
      return new Response(encoded as BodyInit, {
        status: res.status,
        statusText: res.statusText,
        headers: encodedHeaders(res, enc, encoded.byteLength),
      })
    })
  }

  const mw: Middleware = ({ req, next }) => {
    const rawAe = req.headers.get("accept-encoding")
    if (!rawAe) return next()
    const enc: "zstd" | "br" | "gzip" | null =
      preferZstd && acceptsEncoding(rawAe, "zstd")
        ? "zstd"
        : preferBrotli && acceptsEncoding(rawAe, "br")
          ? "br"
          : acceptsEncoding(rawAe, "gzip")
            ? "gzip"
            : null
    if (enc === null) return next()

    const out = next()
    if (isThenable<HandlerReturn>(out)) {
      return out.then((v) => finishValue(v, enc))
    }
    return finishValue(out, enc)
  }

  return tagMiddleware(mw, "@hyper/compress")
}
