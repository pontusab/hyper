/**
 * File placement and import rewriting at install time.
 *
 * Two responsibilities:
 *
 * 1. `resolveTarget(file, name, baseDir)` decides where a manifest file
 *    lands in the user's project. Honors per-file `target` placeholders
 *    (`@base/`, `@root/`, `@grok/`, `~/`) and falls back to
 *    `<baseDir>/<componentName>/<rel>` for package-derived files or the
 *    project root for hand-authored ones.
 *
 * 2. `rewriteFile(contents, ctx)` rewrites `@hyper/<x>` imports in source
 *    files to whatever alias the user configured:
 *      alias: "@hyper"      — pass-through (most projects)
 *      alias: "@/lib/hyper" — `@hyper/core` → `@/lib/hyper/core`
 *      alias: "relative"    — `@hyper/core` → computed relative path
 *
 *    Subpath aliases declared by each component (`@hyper/core/bun` →
 *    `core/adapters/bun`) are applied via the `subpathsByComponent` map.
 *
 * Both are pure functions — no I/O.
 */

import { lstat, realpath } from "node:fs/promises"
import { isAbsolute, posix, resolve, sep } from "node:path"
import type { HyperRuntime } from "../config/types.ts"
import type { RegistryFile } from "./types.ts"

const MANIFEST_ALIAS = "@hyper"

/** File extensions whose contents go through `rewriteFile`. */
const REWRITABLE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"])

export interface RewriteContext {
  /** User-configured alias (`@hyper`, `@/lib/hyper`, or `"relative"`). */
  readonly alias: string
  /** Where the file ends up, relative to the project root. Used for relative mode. */
  readonly targetPath: string
  /** Where components are installed, relative to the project root. */
  readonly baseDir: string
  /** Target runtime for copy-in `@hyper/core/platform` driver binding. Default: `"bun"`. */
  readonly runtime?: HyperRuntime
  /**
   * Subpath maps for every component being processed in this batch. Lets
   * `@hyper/core/bun` resolve to `core/adapters/bun` (since that's where
   * the file lives in the manifest).
   *
   * Already accounted for in the manifest itself for cross-component refs,
   * but we re-apply for safety in case manifests evolve.
   */
  readonly subpathsByComponent: ReadonlyMap<string, Readonly<Record<string, string>>>
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

const REWRITE_PATTERN = new RegExp(
  // Capture: from / import / dynamic-import / triple-slash / require, then quoted spec.
  `((?:from\\s*|import\\s*\\(?\\s*|require\\s*\\(\\s*)["'\`])${escapeRegex(MANIFEST_ALIAS)}\\/([a-z0-9-]+)((?:\\/[^"'\`]+)?)["'\`]`,
  "g",
)

function rewritePlatformDriver(contents: string, ctx: RewriteContext): string {
  const driver =
    ctx.runtime === "cloudflare"
      ? "./platform/web.ts"
      : ctx.runtime === "node"
        ? "./platform/node.ts"
        : null
  if (!driver) return contents
  const barrel = posix.join(toPosix(ctx.baseDir).replace(/\/+$/, ""), "core/platform.ts")
  if (toPosix(ctx.targetPath) !== barrel) return contents
  return contents.replace(`export * from "./platform/bun.ts"`, `export * from "${driver}"`)
}

/**
 * Rewrite the contents of one file according to the user's runtime and alias choices.
 *
 * Pure function — no I/O.
 */
export function rewriteFile(contents: string, ctx: RewriteContext): string {
  const withRuntime = rewritePlatformDriver(contents, ctx)
  if (ctx.alias === MANIFEST_ALIAS) return withRuntime

  return withRuntime.replace(REWRITE_PATTERN, (_full, prefix: string, pkg: string, sub: string) => {
    const trailingQuote = prefix.slice(-1) // " ' or `
    const subPath = sub ? sub.slice(1) : ""

    // Resolve subpath through the component's map if relevant.
    const resolvedSub = subPath ? (ctx.subpathsByComponent.get(pkg)?.[subPath] ?? subPath) : ""

    if (ctx.alias === "relative") {
      const fileTarget = resolvedSub ? `${pkg}/${resolvedSub}` : `${pkg}/index`
      const absInstalled = posix.join(ctx.baseDir, `${fileTarget}.ts`)
      const fromDir = posix.dirname(toPosix(ctx.targetPath))
      let relPath = posix.relative(fromDir, absInstalled)
      if (!relPath.startsWith(".")) relPath = `./${relPath}`
      return `${prefix}${relPath}${trailingQuote}`
    }

    // Custom alias — `@/lib/hyper`, `~/hyper`, etc.
    const tail = resolvedSub ? `/${pkg}/${resolvedSub}` : `/${pkg}`
    return `${prefix}${ctx.alias}${tail}${trailingQuote}`
  })
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/")
}

export interface ResolvedTarget {
  /** Project-relative path where this file should land. */
  readonly relPath: string
  /**
   * Whether the contents should pass through `rewriteFile` (alias rewriting).
   * False for markdown, JSON, env files, and anything else that isn't source.
   */
  readonly rewriteImports: boolean
  /**
   * Set when the manifest used a placeholder we don't recognize. The CLI
   * surfaces this as a warning and falls back to a literal path.
   */
  readonly warning?: string
}

/**
 * Resolve a manifest file to a project-relative install path.
 *
 * Honors per-file `target` overrides with a small set of placeholders
 * (`@base`, `@root`, `@grok`, `~`). Unrecognized `@<word>/` prefixes are
 * passed through verbatim with a warning. Falls back to today's behavior
 * when no `target` is set:
 *
 *   - paths starting with `<componentName>/` go under `<baseDir>/`
 *   - anything else is a project-root drop (e.g. `AGENTS.md`)
 *
 * Throws when the result is outside the project: registries can be third-party, and
 * their manifests decide these paths.
 */
/** Project control files that a third-party registry component must never create or overwrite. */
const DENIED_ROOT_FILES = new Set([
  "bunfig.toml",
  ".bunfig.toml",
  ".npmrc",
  "package.json",
  "hyper.config.json",
  "hyper.lock.json",
])

export function isDeniedControlPath(relPath: string): boolean {
  const lower = relPath.toLowerCase()
  if (lower === ".git" || lower.startsWith(".git/")) return true
  if (DENIED_ROOT_FILES.has(lower)) return true
  const base = posix.basename(lower)
  if (base === ".env" || base.startsWith(".env.")) return true
  return false
}

/**
 * Normalize a project-relative path to POSIX form, returning `null` if it is
 * empty, absolute, contains null bytes or `..` segments, or carries a drive prefix.
 */
export function normalizeProjectRelPath(relPath: string): string | null {
  if (!relPath || relPath.includes("\0") || isAbsolute(relPath)) return null
  const posixRel = toPosix(relPath)
  if (posixRel.split("/").includes("..")) return null
  const rawNormalized = posix.normalize(posixRel)
  const normalized = rawNormalized.replace(/\/+$/, "")
  if (
    normalized === "" ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    posix.isAbsolute(rawNormalized) ||
    /^[a-z]:/i.test(normalized)
  ) {
    return null
  }
  return normalized
}

export function resolveTarget(
  file: RegistryFile,
  componentName: string,
  baseDir: string,
): ResolvedTarget {
  if (file.path.includes("\0") || file.target?.includes("\0")) {
    throw new Error(
      `Registry component "${componentName}" tried to write an invalid path containing a null byte.`,
    )
  }
  const trimmedTarget = file.target?.trim()
  if (trimmedTarget?.startsWith("@base/")) {
    const suffix = toPosix(trimmedTarget.slice("@base/".length))
    if (suffix.split("/").includes("..") || posix.isAbsolute(suffix)) {
      throw new Error(
        `Registry component "${componentName}" tried to write outside the project or baseDir: ${trimmedTarget}`,
      )
    }
  }
  const resolved = resolveUnchecked(file, componentName, baseDir)
  if (resolved.relPath.includes("\0")) {
    throw new Error(
      `Registry component "${componentName}" tried to write an invalid path containing a null byte.`,
    )
  }
  const rawNormalized = posix.normalize(toPosix(resolved.relPath))
  const path = rawNormalized.replace(/\/+$/, "")
  if (
    path === "" ||
    path === "." ||
    path === ".." ||
    path.startsWith("../") ||
    posix.isAbsolute(rawNormalized) ||
    /^[a-z]:/i.test(path)
  ) {
    throw new Error(
      `Registry component "${componentName}" tried to write outside the project: ${resolved.relPath}`,
    )
  }
  if (isDeniedControlPath(path)) {
    throw new Error(
      `Registry component "${componentName}" tried to write a protected project control file: ${path}`,
    )
  }
  return { ...resolved, relPath: path }
}

/**
 * Resolve a lockfile-recorded relative path inside `cwd`, rejecting `..`,
 * absolute paths, drive prefixes, null bytes, and empty/root paths.
 */
export function resolveProjectPath(cwd: string, relPath: string): string | null {
  const normalized = normalizeProjectRelPath(relPath)
  if (normalized === null) return null
  const root = resolve(cwd)
  const prefix = root.endsWith(sep) ? root : root + sep
  const abs = resolve(root, normalized)
  if (!abs.startsWith(prefix)) return null
  return abs
}

/**
 * Symlink-safe variant of `resolveProjectPath()`: resolves `cwd` via `realpath()`
 * and walks every existing path segment with `lstat()`, failing closed (`null`) if
 * any existing directory or target file is a symlink or escapes the project root.
 */
export async function resolveSafeProjectPath(cwd: string, relPath: string): Promise<string | null> {
  const normalized = normalizeProjectRelPath(relPath)
  if (normalized === null) return null

  const root = resolve(cwd)
  const realRoot = await realpath(root).catch(() => root)
  const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep
  const segments = normalized.split("/")

  let cur = realRoot
  for (let i = 0; i < segments.length; i++) {
    cur = resolve(cur, segments[i]!)
    if (!cur.startsWith(prefix)) return null
    try {
      const st = await lstat(cur)
      if (st.isSymbolicLink()) return null
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        // Remaining segments do not exist yet; finish resolving lexically inside realRoot.
        const finalAbs = resolve(realRoot, normalized)
        return finalAbs.startsWith(prefix) ? finalAbs : null
      }
      return null
    }
  }
  return cur.startsWith(prefix) ? cur : null
}

function resolveUnchecked(
  file: RegistryFile,
  componentName: string,
  baseDir: string,
): ResolvedTarget {
  const target = file.target?.trim()
  if (target) {
    const expansion = expandPlaceholder(target, baseDir)
    return {
      relPath: posix.normalize(expansion.path),
      rewriteImports: shouldRewriteByExt(expansion.path),
      ...(expansion.warning !== undefined && { warning: expansion.warning }),
    }
  }
  // Package-derived files live under `<baseDir>/`; untargeted authored files stay at project root.
  if (file.path.startsWith(`${componentName}/`)) {
    return {
      relPath: posix.join(baseDir, file.path),
      rewriteImports: shouldRewriteByExt(file.path),
    }
  }
  return {
    relPath: file.path,
    rewriteImports: shouldRewriteByExt(file.path),
  }
}

interface PlaceholderExpansion {
  readonly path: string
  readonly warning?: string
}

function expandPlaceholder(target: string, baseDir: string): PlaceholderExpansion {
  if (target.startsWith("@base/"))
    return { path: posix.join(baseDir, target.slice("@base/".length)) }
  if (target === "@base") return { path: baseDir }
  if (target.startsWith("@root/")) return { path: target.slice("@root/".length) }
  if (target.startsWith("~/")) return { path: target.slice(2) }
  if (target.startsWith("@grok/"))
    return { path: posix.join(".grok", target.slice("@grok/".length)) }
  // Unknown placeholder — pass through, warn the caller.
  if (/^@[a-z][a-z0-9_-]*\//i.test(target)) {
    return {
      path: target,
      warning: `Unknown target placeholder in "${target}" — writing to literal path. Known placeholders: @base, @root, @grok, ~`,
    }
  }
  return { path: target }
}

function shouldRewriteByExt(path: string): boolean {
  const dot = path.lastIndexOf(".")
  if (dot < 0) return false
  const ext = path.slice(dot).toLowerCase()
  return REWRITABLE_EXTS.has(ext)
}
