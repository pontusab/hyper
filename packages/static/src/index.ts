/**
 * @hyper/static — zero-copy static file & SPA server plugin for Hyper.
 *
 * Uses `Bun.file()` directly so Bun streams files via OS `sendfile` with
 * zero JS buffer copies. Supports:
 *   - Strict root-sandboxed path resolution + null-byte & dotfile guards
 *   - Fast `mtime + size` ETags & `If-None-Match` / `If-Modified-Since` → 304
 *   - Zero-copy HTTP Range requests (`206 Partial Content`) via `Bun.file().slice()`
 *   - Precompressed `.zst` / `.br` / `.gz` sidecar negotiation
 *   - Index resolution & SPA fallback (`spa: true`)
 *
 * Usage:
 *   new Hyper().use(staticFiles({ root: "./public", spa: true }))
 */

import { realpath, stat } from "node:fs/promises"
import { resolve, sep } from "node:path"
import { type HyperPlugin, acceptsEncoding, requestPathname } from "@hyper/core"

export interface StaticConfig {
  /** Directory on disk to serve files from. */
  readonly root: string
  /** URL mount prefix. Default: "/". */
  readonly prefix?: string
  /** Directory index file(s). Pass `false` to disable. Default: "index.html". */
  readonly index?: string | readonly string[] | false
  /**
   * SPA fallback for GET/HEAD requests with no matching file.
   * `true` serves `index.html`; pass a relative path for a custom fallback file.
   */
  readonly spa?: boolean | string
  /** How to handle dotfile path segments (e.g. `.env`, `.git`). Default: "deny". */
  readonly dotfiles?: "deny" | "ignore" | "allow"
  /** Emit weak ETags (`size-mtime`) and respond `304` to `If-None-Match`. Default: true. */
  readonly etag?: boolean
  /** Emit `Last-Modified` and respond `304` to `If-Modified-Since`. Default: true. */
  readonly lastModified?: boolean
  /** `Cache-Control: public, max-age=<n>` in seconds. Default: 0. */
  readonly maxAge?: number
  /** Append `, immutable` to `Cache-Control`. Default: false. */
  readonly immutable?: boolean
  /** Explicit `Cache-Control` header value or per-path resolver. Overrides `maxAge`/`immutable`. */
  readonly cacheControl?: string | ((relativePath: string) => string | undefined)
  /**
   * Serve the smallest accepted `.zst`, `.br`, or `.gz` file next to the original. Ones
   * older than the original are ignored. Create them with `hyper compress <dir>`.
   * Default: false.
   */
  readonly precompressed?: boolean
  /** Enable HTTP `Range` (`206 Partial Content`) requests. Default: true. */
  readonly range?: boolean
  /**
   * Follow symlinks whose target lies outside `root`. Disabled by default so a
   * symlink inside the static directory cannot expose files like `/etc/passwd`
   * or `.env` outside the sandbox. Default: false.
   */
  readonly followSymlinks?: boolean
  /** Extra headers attached to every static file response. */
  readonly headers?: Readonly<Record<string, string>>
}

const PRECOMPRESSED_CANDIDATES: ReadonlyArray<readonly [string, string]> = [
  ["zstd", ".zst"],
  ["br", ".br"],
  ["gzip", ".gz"],
]

function normalizePrefix(prefix: string | undefined): string {
  if (!prefix || prefix === "/") return "/"
  let p = prefix.startsWith("/") ? prefix : `/${prefix}`
  while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1)
  return p
}

function hasDotSegment(relPath: string): boolean {
  let start = 0
  const len = relPath.length
  while (start < len) {
    let end = relPath.indexOf("/", start)
    if (end === -1) end = len
    if (end > start && relPath.charCodeAt(start) === 46 /* '.' */) {
      return true
    }
    start = end + 1
  }
  return false
}

function matchesIfNoneMatch(header: string, etag: string): boolean {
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

function parseByteRange(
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
    const suffix = Number(endStr)
    if (!Number.isInteger(suffix) || suffix <= 0) return "invalid"
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(startStr)
    if (!Number.isInteger(start) || start < 0) return "invalid"
    if (endStr === "") {
      end = size - 1
    } else {
      end = Number(endStr)
      if (!Number.isInteger(end) || end < start) return "invalid"
      if (end >= size) end = size - 1
    }
  }
  if (start >= size || start > end) return "invalid"
  return { start, end }
}

function buildDefaultCacheControl(maxAge: number, immutable: boolean): string | null {
  if (maxAge <= 0 && !immutable) return null
  return immutable ? `public, max-age=${maxAge}, immutable` : `public, max-age=${maxAge}`
}

async function statSafe(path: string): Promise<import("node:fs").Stats | null> {
  try {
    return await stat(path)
  } catch {
    return null
  }
}

/**
 * Create a standalone static file request handler. Returns `undefined` when
 * the request does not match a file so callers can fall through to routing.
 */
export function serveStatic(config: StaticConfig): (req: Request) => Promise<Response | undefined> {
  const handle = createHandler(config)
  return (req) => handle(req, "all")
}

/**
 * `"files"` answers only for files that exist. `"rest"` covers what else `serveStatic()` does:
 * refusing dotfiles and bad paths, and the SPA fallback. The plugin asks the app's routes between.
 */
type Stage = "all" | "files" | "rest"

function createHandler(
  config: StaticConfig,
): (req: Request, stage: Stage) => Promise<Response | undefined> {
  if (!config.root || config.root.trim() === "") {
    throw new Error(
      "@hyper/static: `root` directory is required. " +
        "Why: static file serving must be anchored to an explicit sandbox directory. " +
        'Fix: pass `root: "./public"` (or an absolute path).',
    )
  }

  const rootDir = resolve(config.root)
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : rootDir + sep
  const followSymlinks = config.followSymlinks === true
  let realRootPromise: Promise<string> | null = null
  const getRealRoot = (): Promise<string> => {
    if (realRootPromise === null) {
      realRootPromise = realpath(rootDir).catch(() => rootDir)
    }
    return realRootPromise
  }
  const isInsideRealRoot = async (absPath: string): Promise<boolean> => {
    if (followSymlinks) return true
    try {
      const [realRoot, realTarget] = await Promise.all([getRealRoot(), realpath(absPath)])
      const realPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep
      return realTarget === realRoot || realTarget.startsWith(realPrefix)
    } catch {
      return false
    }
  }
  const prefix = normalizePrefix(config.prefix)
  const prefixWithSlash = prefix === "/" ? "/" : `${prefix}/`
  const indexFiles: readonly string[] =
    config.index === false
      ? []
      : config.index === undefined
        ? ["index.html"]
        : typeof config.index === "string"
          ? [config.index]
          : config.index
  const spaFallback =
    config.spa === true ? "index.html" : typeof config.spa === "string" ? config.spa : null
  const dotfiles = config.dotfiles ?? "deny"
  const useEtag = config.etag ?? true
  const useLastModified = config.lastModified ?? true
  const precompressed = config.precompressed ?? false
  const enableRange = config.range ?? true
  const defaultCacheControl =
    typeof config.cacheControl === "string"
      ? config.cacheControl
      : buildDefaultCacheControl(config.maxAge ?? 0, config.immutable ?? false)
  const cacheControlFn = typeof config.cacheControl === "function" ? config.cacheControl : null
  const extraHeaderEntries: ReadonlyArray<readonly [string, string]> = config.headers
    ? Object.entries(config.headers)
    : []

  const resolveSafe = (rel: string): string | null => {
    const abs = resolve(rootDir, rel)
    if (abs !== rootDir && !abs.startsWith(rootPrefix)) return null
    return abs
  }

  const respondFile = async (
    req: Request,
    absPath: string,
    relPath: string,
    fileStat: import("node:fs").Stats,
    isHead: boolean,
  ): Promise<Response> => {
    let servePath = absPath
    let serveSize = fileStat.size
    let encoding: string | null = null

    if (precompressed) {
      const rawAe = req.headers.get("accept-encoding")
      if (rawAe) {
        const accepted = PRECOMPRESSED_CANDIDATES.filter(([name]) => acceptsEncoding(rawAe, name))
        const stats = await Promise.all(accepted.map(([, ext]) => statSafe(absPath + ext)))
        // Whole seconds, because some file systems and archives store no more than that.
        const sourceSec = Math.floor(fileStat.mtimeMs / 1000)
        for (const [i, compStat] of stats.entries()) {
          if (!compStat?.isFile() || compStat.size >= serveSize) continue
          if (Math.floor(compStat.mtimeMs / 1000) < sourceSec) continue
          const candidate = absPath + accepted[i]![1]
          if (!(await isInsideRealRoot(candidate))) continue
          servePath = candidate
          serveSize = compStat.size
          encoding = accepted[i]![0]
        }
      }
    }

    const headers = new Headers()
    const baseFile = Bun.file(absPath)
    if (baseFile.type) headers.set("content-type", baseFile.type)

    const cc = cacheControlFn ? cacheControlFn(relPath) : defaultCacheControl
    if (cc) headers.set("cache-control", cc)

    if (encoding !== null) {
      headers.set("content-encoding", encoding)
      headers.append("vary", "Accept-Encoding")
    } else if (precompressed) {
      headers.append("vary", "Accept-Encoding")
    }

    for (let i = 0; i < extraHeaderEntries.length; i++) {
      const pair = extraHeaderEntries[i]!
      headers.set(pair[0], pair[1])
    }

    const mtimeMs = Math.floor(fileStat.mtimeMs)
    const etagVal = useEtag
      ? `W/"${serveSize.toString(16)}-${mtimeMs.toString(16)}${encoding ? `-${encoding}` : ""}"`
      : null
    if (etagVal !== null) headers.set("etag", etagVal)

    const lastModStr = useLastModified ? new Date(mtimeMs).toUTCString() : null
    if (lastModStr !== null) headers.set("last-modified", lastModStr)

    // Conditional GET / HEAD checks
    const inm = req.headers.get("if-none-match")
    if (etagVal !== null && inm !== null && matchesIfNoneMatch(inm, etagVal)) {
      return new Response(null, { status: 304, headers })
    }
    if (inm === null && lastModStr !== null) {
      const ims = req.headers.get("if-modified-since")
      if (ims !== null) {
        const imsTime = Date.parse(ims)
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
          headers.set("content-range", `bytes */${serveSize}`)
          return new Response(null, { status: 416, headers })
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

  return async (req, stage) => {
    const refuse = (text: string, status: number): Response | undefined =>
      stage === "files" ? undefined : new Response(text, { status })
    const method = req.method
    if (method !== "GET" && method !== "HEAD") return undefined
    const isHead = method === "HEAD"

    const rawPath = requestPathname(req)
    let subPath: string
    if (prefix === "/") {
      subPath = rawPath.slice(1)
    } else if (rawPath === prefix) {
      subPath = ""
    } else if (rawPath.startsWith(prefixWithSlash)) {
      subPath = rawPath.slice(prefixWithSlash.length)
    } else {
      return undefined
    }

    let decoded: string
    try {
      decoded = decodeURIComponent(subPath)
    } catch {
      return refuse("Bad Request", 400)
    }

    if (decoded.includes("\0") || decoded.includes("\\")) {
      return refuse("Bad Request", 400)
    }

    const normalizedRel = decoded.replace(/^\/+/, "")
    if (
      normalizedRel === ".." ||
      normalizedRel.startsWith("../") ||
      normalizedRel.includes("/../") ||
      normalizedRel.endsWith("/..")
    ) {
      return refuse("Forbidden", 403)
    }
    if (normalizedRel.length > 0 && hasDotSegment(normalizedRel)) {
      if (dotfiles === "deny") return refuse("Forbidden", 403)
      if (dotfiles === "ignore") return undefined
    }

    const abs = resolveSafe(normalizedRel)
    if (abs === null) return refuse("Forbidden", 403)

    const s = stage === "rest" ? null : await statSafe(abs)
    if (s?.isFile()) {
      if (!(await isInsideRealRoot(abs))) return new Response("Forbidden", { status: 403 })
      return respondFile(req, abs, normalizedRel, s, isHead)
    }

    if (s?.isDirectory() && indexFiles.length > 0) {
      for (let i = 0; i < indexFiles.length; i++) {
        const idxName = indexFiles[i]!
        const idxRel = normalizedRel ? `${normalizedRel.replace(/\/+$/, "")}/${idxName}` : idxName
        const idxAbs = resolveSafe(idxRel)
        if (idxAbs === null) continue
        const idxStat = await statSafe(idxAbs)
        if (idxStat?.isFile() && (await isInsideRealRoot(idxAbs))) {
          return respondFile(req, idxAbs, idxRel, idxStat, isHead)
        }
      }
    }

    if (spaFallback !== null && stage !== "files") {
      const lastSlash = normalizedRel.lastIndexOf("/")
      const lastSeg = lastSlash === -1 ? normalizedRel : normalizedRel.slice(lastSlash + 1)
      // Do not serve SPA HTML for missing asset files with extensions (e.g. `.js`, `.css`, `.png`).
      if (!lastSeg.includes(".")) {
        const spaAbs = resolveSafe(spaFallback)
        if (spaAbs !== null) {
          const spaStat = await statSafe(spaAbs)
          if (spaStat?.isFile() && (await isInsideRealRoot(spaAbs))) {
            return respondFile(req, spaAbs, spaFallback, spaStat, isHead)
          }
        }
      }
    }

    return undefined
  }
}

/**
 * Hyper plugin that serves static files. A file wins over a route with the same path, and a
 * route wins over the SPA fallback.
 */
export function staticFiles(config: StaticConfig): HyperPlugin {
  const handle = createHandler(config)
  return {
    name: "@hyper/static",
    request: {
      preRoute: ({ req }) => handle(req, "files"),
      onNotFound: ({ req }) => handle(req, "rest"),
    },
  }
}
