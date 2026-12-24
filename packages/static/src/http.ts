/**
 * HTTP static file response builder: precompression negotiation, conditional GET,
 * header merging, and zero-copy byte Range responses.
 */

import type { Stats } from "node:fs"
import { acceptsEncoding } from "@hyper/core"
import { type StaticSandbox, statSafe } from "./sandbox.ts"

const PRECOMPRESSED_CANDIDATES: ReadonlyArray<readonly [string, string]> = [
  ["zstd", ".zst"],
  ["br", ".br"],
  ["gzip", ".gz"],
]

const DIGITS_RE = /^\d+$/

export interface FileResponderOptions {
  readonly sandbox: StaticSandbox
  readonly useEtag: boolean
  readonly useLastModified: boolean
  readonly precompressed: boolean
  readonly enableRange: boolean
  readonly defaultCacheControl: string | null
  readonly cacheControlFn: ((relativePath: string) => string | undefined) | null
  readonly extraHeaderEntries: ReadonlyArray<readonly [string, string]>
}

export function buildDefaultCacheControl(maxAge: number, immutable: boolean): string | null {
  if (maxAge <= 0 && !immutable) return null
  return immutable ? `public, max-age=${maxAge}, immutable` : `public, max-age=${maxAge}`
}

export function matchesIfNoneMatch(header: string, etag: string): boolean {
  const trimmed = header.trim()
  if (trimmed === "*") return true
  const target = etag.startsWith("W/") ? etag.slice(2) : etag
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

function parseRangeBound(raw: string): number | null {
  if (!DIGITS_RE.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : null
}

export function parseByteRange(
  rangeHeader: string,
  size: number,
): { readonly start: number; readonly end: number } | "invalid" | null {
  if (!rangeHeader.startsWith("bytes=")) return null
  const spec = rangeHeader.slice(6).trim()
  // Only single-range requests are served as 206; multi-range falls back to full body.
  if (spec.includes(",")) return null
  const dash = spec.indexOf("-")
  if (dash === -1) return "invalid"
  const startStr = spec.slice(0, dash).trim()
  const endStr = spec.slice(dash + 1).trim()

  let start: number
  let end: number
  if (startStr === "") {
    const suffix = parseRangeBound(endStr)
    if (suffix === null || suffix <= 0) return "invalid"
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    const parsedStart = parseRangeBound(startStr)
    if (parsedStart === null) return "invalid"
    start = parsedStart
    if (endStr === "") {
      end = size - 1
    } else {
      const parsedEnd = parseRangeBound(endStr)
      if (parsedEnd === null || parsedEnd < start) return "invalid"
      end = parsedEnd >= size ? size - 1 : parsedEnd
    }
  }
  if (start >= size || start > end) return "invalid"
  return { start, end }
}

function applyExtraHeaders(
  headers: Headers,
  entries: ReadonlyArray<readonly [string, string]>,
): void {
  for (let i = 0; i < entries.length; i++) {
    const [name, value] = entries[i]!
    const lower = name.toLowerCase()
    if (lower === "server") continue
    if (lower === "vary" || lower === "set-cookie") {
      headers.append(name, value)
    } else {
      headers.set(name, value)
    }
  }
}

export function createFileResponder(options: FileResponderOptions) {
  const {
    sandbox,
    useEtag,
    useLastModified,
    precompressed,
    enableRange,
    defaultCacheControl,
    cacheControlFn,
    extraHeaderEntries,
  } = options

  return async (
    req: Request,
    absPath: string,
    relativePath: string,
    fileStat: Stats,
    isHead: boolean,
  ): Promise<Response> => {
    let servePath = absPath
    let serveSize = fileStat.size
    let encoding: string | null = null

    if (precompressed) {
      const acceptEncoding = req.headers.get("accept-encoding")
      if (acceptEncoding) {
        const accepted = PRECOMPRESSED_CANDIDATES.filter(([name]) =>
          acceptsEncoding(acceptEncoding, name),
        )
        const stats = await Promise.all(accepted.map(([, ext]) => statSafe(absPath + ext)))
        // Whole seconds, because some file systems and archives store no more than that.
        const sourceSec = Math.floor(fileStat.mtimeMs / 1000)
        for (const [i, compStat] of stats.entries()) {
          if (!compStat?.isFile() || compStat.size >= serveSize) continue
          if (Math.floor(compStat.mtimeMs / 1000) < sourceSec) continue
          const candidate = absPath + accepted[i]![1]
          if ((await sandbox.checkTarget(candidate)) !== "ok") continue
          servePath = candidate
          serveSize = compStat.size
          encoding = accepted[i]![0]
        }
      }
    }

    const headers = new Headers()
    const baseFile = Bun.file(absPath)
    if (baseFile.type) headers.set("content-type", baseFile.type)

    const cacheControl = cacheControlFn ? cacheControlFn(relativePath) : defaultCacheControl
    if (cacheControl) headers.set("cache-control", cacheControl)

    if (encoding !== null) {
      headers.set("content-encoding", encoding)
      headers.append("vary", "Accept-Encoding")
    } else if (precompressed) {
      headers.append("vary", "Accept-Encoding")
    }

    applyExtraHeaders(headers, extraHeaderEntries)

    const mtimeMs = Math.floor(fileStat.mtimeMs)
    const etagVal = useEtag
      ? `W/"${serveSize.toString(16)}-${mtimeMs.toString(16)}${encoding ? `-${encoding}` : ""}"`
      : null
    if (etagVal !== null) headers.set("etag", etagVal)

    const lastModStr = useLastModified ? new Date(mtimeMs).toUTCString() : null
    if (lastModStr !== null) headers.set("last-modified", lastModStr)

    // Conditional GET / HEAD checks
    const ifNoneMatch = req.headers.get("if-none-match")
    if (etagVal !== null && ifNoneMatch !== null && matchesIfNoneMatch(ifNoneMatch, etagVal)) {
      return new Response(null, { status: 304, headers })
    }
    if (ifNoneMatch === null && lastModStr !== null) {
      const ifModifiedSince = req.headers.get("if-modified-since")
      if (ifModifiedSince !== null) {
        const imsTime = Date.parse(ifModifiedSince)
        if (!Number.isNaN(imsTime) && Math.floor(mtimeMs / 1000) * 1000 <= imsTime) {
          return new Response(null, { status: 304, headers })
        }
      }
    }

    if (enableRange) headers.set("accept-ranges", "bytes")

    const fileHandle = servePath === absPath ? baseFile : Bun.file(servePath)

    if (enableRange && serveSize > 0) {
      const rangeHeader = req.headers.get("range")
      // A client resuming a download sends the date it has. If the file changed since, a part of
      // the new one would be glued to the old one. Weak ETags aren't exact enough to compare.
      const ifRange = req.headers.get("if-range")
      const unchanged = ifRange === null || ifRange === headers.get("last-modified")
      if (rangeHeader !== null && unchanged) {
        const parsed = parseByteRange(rangeHeader, serveSize)
        if (parsed === "invalid") {
          const rangeHeaders = new Headers({
            "content-range": `bytes */${serveSize}`,
            "accept-ranges": "bytes",
          })
          if (precompressed) rangeHeaders.append("vary", "Accept-Encoding")
          return new Response(null, { status: 416, headers: rangeHeaders })
        }
        if (parsed !== null) {
          const chunkLen = parsed.end - parsed.start + 1
          headers.set("content-range", `bytes ${parsed.start}-${parsed.end}/${serveSize}`)
          headers.set("content-length", chunkLen.toString())
          return new Response(isHead ? null : fileHandle.slice(parsed.start, parsed.end + 1), {
            status: 206,
            headers,
          })
        }
      }
    }

    headers.set("content-length", serveSize.toString())
    return new Response(isHead ? null : fileHandle, { status: 200, headers })
  }
}
