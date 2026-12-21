/**
 * @hyper/compress — content-negotiated zstd / brotli / gzip compression.
 *
 * Wired as middleware (not a plugin) because we need to return a new
 * Response. Inspect the handler's response, negotiate the encoding
 * (zstd → br → gzip), and compress in a single sync pass using Bun 1.5's
 * native Rust zstd / node:zlib brotli / gzip.
 *
 * Defaults follow the "safe-by-default" philosophy:
 *   - Only compress text/*, application/json, javascript, xml, svg, wasm.
 *     No images/video/audio.
 *   - Skip responses smaller than 1 KB (overhead dominates).
 *   - Always set `Vary: Accept-Encoding` when we might compress.
 */

import {
  brotliCompressSync,
  gzipSync,
  constants as zlibConstants,
  zstdCompressSync,
} from "node:zlib"
import { type HandlerReturn, type Middleware, coerce, isThenable } from "@hyper/core"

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

export function compress(config: CompressConfig = {}): Middleware {
  const threshold = config.threshold ?? 1024
  const preferZstd = config.zstd ?? true
  const preferBrotli = config.brotli ?? true
  const types = config.types ? [...DEFAULT_TYPES, ...config.types] : DEFAULT_TYPES
  const zstdOpts = {
    params: { [zlibConstants.ZSTD_c_compressionLevel]: config.level?.zstd ?? 3 },
  }
  const brOpts = {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: config.level?.brotli ?? 5 },
  }
  const gzipOpts = { level: config.level?.gzip ?? 6 }

  const finishCompress = async (res: Response, enc: "zstd" | "br" | "gzip"): Promise<Response> => {
    if (res.headers.has("content-encoding")) return res
    const rawCt = res.headers.get("content-type")
    if (!rawCt || !isCompressibleType(rawCt.toLowerCase(), types)) return res

    const body = new Uint8Array(await res.arrayBuffer())
    // Always signal negotiation even if we don't compress.
    if (body.byteLength < threshold) {
      const hh = new Headers(res.headers)
      hh.append("vary", "Accept-Encoding")
      return new Response(body, { status: res.status, statusText: res.statusText, headers: hh })
    }

    const encoded =
      enc === "zstd"
        ? zstdCompressSync(body, zstdOpts)
        : enc === "br"
          ? brotliCompressSync(body, brOpts)
          : gzipSync(body, gzipOpts)

    const headers = new Headers(res.headers)
    headers.set("content-encoding", enc)
    headers.set("content-length", encoded.byteLength.toString())
    headers.append("vary", "Accept-Encoding")
    return new Response(encoded, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }

  return ({ req, next }) => {
    const rawAe = req.headers.get("accept-encoding")
    if (!rawAe) return next()
    const ae = rawAe.toLowerCase()
    const enc: "zstd" | "br" | "gzip" | null =
      preferZstd && ae.includes("zstd")
        ? "zstd"
        : preferBrotli && ae.includes("br")
          ? "br"
          : ae.includes("gzip")
            ? "gzip"
            : null
    if (enc === null) return next()

    const out = next()
    if (isThenable<HandlerReturn>(out)) {
      return out.then((v) => finishCompress(v instanceof Response ? v : coerce(v), enc))
    }
    return finishCompress(out instanceof Response ? out : coerce(out), enc)
  }
}
