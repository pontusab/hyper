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

import { type HyperPlugin, requestPathname } from "@hyper/core"
import { buildDefaultCacheControl, createFileResponder } from "./http.ts"
import { type DotfilesPolicy, createSandbox, hasDotSegment, statSafe } from "./sandbox.ts"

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
  readonly dotfiles?: DotfilesPolicy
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

function normalizePrefix(prefix: string | undefined): string {
  if (!prefix || prefix === "/") return "/"
  let normalized = prefix.startsWith("/") ? prefix : `/${prefix}`
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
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

  const dotfiles = config.dotfiles ?? "deny"
  const sandbox = createSandbox(config.root, config.followSymlinks === true, dotfiles)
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

  const respondFile = createFileResponder({
    sandbox,
    useEtag: config.etag ?? true,
    useLastModified: config.lastModified ?? true,
    precompressed: config.precompressed ?? false,
    enableRange: config.range ?? true,
    defaultCacheControl:
      typeof config.cacheControl === "string"
        ? config.cacheControl
        : buildDefaultCacheControl(config.maxAge ?? 0, config.immutable ?? false),
    cacheControlFn: typeof config.cacheControl === "function" ? config.cacheControl : null,
    extraHeaderEntries: config.headers ? Object.entries(config.headers) : [],
  })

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

    const abs = sandbox.resolveSafe(normalizedRel)
    if (abs === null) return refuse("Forbidden", 403)

    const fileStat = stage === "rest" ? null : await statSafe(abs)
    if (fileStat?.isFile()) {
      const targetCheck = await sandbox.checkTarget(abs)
      if (targetCheck === "outside") return new Response("Forbidden", { status: 403 })
      if (targetCheck === "dotfile") {
        return dotfiles === "deny" ? new Response("Forbidden", { status: 403 }) : undefined
      }
      return respondFile(req, abs, normalizedRel, fileStat, isHead)
    }

    if (fileStat?.isDirectory() && indexFiles.length > 0) {
      for (let i = 0; i < indexFiles.length; i++) {
        const idxName = indexFiles[i]!
        const idxRel = normalizedRel ? `${normalizedRel.replace(/\/+$/, "")}/${idxName}` : idxName
        const idxAbs = sandbox.resolveSafe(idxRel)
        if (idxAbs === null) continue
        const idxStat = await statSafe(idxAbs)
        if (idxStat?.isFile() && (await sandbox.checkTarget(idxAbs)) === "ok") {
          return respondFile(req, idxAbs, idxRel, idxStat, isHead)
        }
      }
    }

    if (spaFallback !== null && stage !== "files") {
      const lastSlash = normalizedRel.lastIndexOf("/")
      const lastSeg = lastSlash === -1 ? normalizedRel : normalizedRel.slice(lastSlash + 1)
      // Do not serve SPA HTML for missing asset files with extensions (e.g. `.js`, `.css`, `.png`).
      if (!lastSeg.includes(".")) {
        const spaAbs = sandbox.resolveSafe(spaFallback)
        if (spaAbs !== null) {
          const spaStat = await statSafe(spaAbs)
          if (spaStat?.isFile() && (await sandbox.checkTarget(spaAbs)) === "ok") {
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
