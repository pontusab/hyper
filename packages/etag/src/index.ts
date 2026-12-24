/**
 * @hyper/etag — standalone xxHash3 ETag & RFC 9110 conditional 304 middleware.
 *
 * Uses Bun's native SIMD `xxHash3` (via `@hyper/core`'s `xxh3`) to compute
 * ETags at gigabytes per second without server-side response caching.
 *
 *   new Hyper().use(etag()).get("/profile", () => ok({ id: 1 }))
 */

import {
  type HandlerReturn,
  type Middleware,
  coerce,
  isThenable,
  tagMiddleware,
  xxh3,
} from "@hyper/core"

export interface ETagConfig {
  /** Emit weak ETags (`W/"..."`). Default: true (RFC 9110 recommended for dynamic responses). */
  readonly weak?: boolean
  /** Minimum body size in bytes before computing an ETag. Default: 0. */
  readonly minBytes?: number
  /** Maximum body size in bytes to buffer for ETag computation. Larger responses pass through untagged. Default: 5 MiB. */
  readonly maxBytes?: number
  /** Headers retained on `304 Not Modified` responses. */
  readonly retainedHeaders?: readonly string[]
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024

const DEFAULT_RETAINED_HEADERS: readonly string[] = Object.freeze([
  "cache-control",
  "content-location",
  "date",
  "etag",
  "expires",
  "vary",
])

/**
 * RFC 9110 weak comparison for `If-None-Match` headers (supports `*` and
 * comma-separated tag lists such as `W/"a", "b"`).
 */
export function matchesIfNoneMatch(header: string, etagValue: string): boolean {
  const trimmed = header.trim()
  if (trimmed === "*") return true
  const target = etagValue.startsWith("W/") ? etagValue.slice(2) : etagValue
  let start = 0
  const len = trimmed.length
  while (start < len) {
    let end = trimmed.indexOf(",", start)
    if (end === -1) end = len
    let tag = trimmed.slice(start, end).trim()
    if (tag.startsWith("W/")) tag = tag.slice(2)
    if (tag === target) return true
    start = end + 1
  }
  return false
}

function buildNotModified(res: Response, etagValue: string, retained: readonly string[]): Response {
  const headers = new Headers()
  for (let i = 0; i < retained.length; i++) {
    const name = retained[i]!
    const val = res.headers.get(name)
    if (val !== null) headers.set(name, val)
  }
  // A session cookie renewed on this request would be lost otherwise.
  for (const cookie of res.headers.getSetCookie()) headers.append("set-cookie", cookie)
  headers.set("etag", etagValue)
  return new Response(null, { status: 304, headers })
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = res.headers.get("content-length")
  if (declared !== null) {
    const parsed = Number(declared)
    if (Number.isFinite(parsed) && parsed > maxBytes) return null
  }
  if (res.body === null) return new Uint8Array(0)
  const cloned = res.clone()
  if (cloned.body === null) return new Uint8Array(0)
  const reader = cloned.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  void res.body.cancel().catch(() => {})
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]!
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export function etag(config: ETagConfig = {}): Middleware {
  const weak = config.weak ?? true
  const minBytes = config.minBytes ?? 0
  const maxBytes = config.maxBytes ?? DEFAULT_MAX_BYTES
  const retained = config.retainedHeaders ?? DEFAULT_RETAINED_HEADERS

  const processResponse = async (req: Request, out: HandlerReturn): Promise<Response> => {
    const res = out instanceof Response ? out : coerce(out)
    // Only tag complete successful responses. A 206 holds part of the file, and its ETag
    // has to be the one of the whole.
    if (res.status !== 200 && res.status !== 203) return res

    const cc = res.headers.get("cache-control")
    if (cc !== null && cc.toLowerCase().includes("no-store")) return res

    const inm = req.headers.get("if-none-match")

    // Honor handler-supplied ETag without re-reading or re-hashing the body.
    const existing = res.headers.get("etag")
    if (existing !== null) {
      if (inm !== null && matchesIfNoneMatch(inm, existing)) {
        return buildNotModified(res, existing, retained)
      }
      return res
    }

    // Skip SSE streams so we never buffer infinite responses.
    const ct = res.headers.get("content-type")
    if (ct !== null && ct.toLowerCase().startsWith("text/event-stream")) return res

    const bytes = await readBoundedBytes(res, maxBytes)
    if (bytes === null) return res
    if (bytes.byteLength < minBytes) {
      return new Response(req.method === "HEAD" ? null : (bytes as Uint8Array<ArrayBuffer>), {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      })
    }

    const digest = xxh3(bytes)
    const tag = weak ? `W/"${digest}"` : `"${digest}"`

    if (inm !== null && matchesIfNoneMatch(inm, tag)) {
      return buildNotModified(res, tag, retained)
    }

    const headers = new Headers(res.headers)
    headers.set("etag", tag)
    return new Response(req.method === "HEAD" ? null : (bytes as Uint8Array<ArrayBuffer>), {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }

  const mw: Middleware = ({ req, next }) => {
    const method = req.method
    if (method !== "GET" && method !== "HEAD") return next()
    const out = next()
    if (isThenable<HandlerReturn>(out)) {
      return out.then((v) => processResponse(req, v))
    }
    return processResponse(req, out)
  }

  return tagMiddleware(mw, "@hyper/etag")
}

/** Alias for {@link etag} when `@hyper/core`'s `etag()` helper is also in scope. */
export const etagMiddleware: typeof etag = etag
