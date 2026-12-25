/** Component file ownership, obsolete-file planning, safe removal, and empty-dir pruning. */

import { lstat, readFile, readdir, rmdir, unlink } from "node:fs/promises"
import { dirname, posix, resolve, sep } from "node:path"
import type { HyperLock, LockedComponent } from "../config/types.ts"
import { isDeniedControlPath, normalizeProjectRelPath, resolveSafeProjectPath } from "./rewrite.ts"

export interface RemovalCandidate {
  readonly component: string
  readonly path: string
  readonly sha256: string
}

export interface PlannedRemoval {
  readonly path: string
  readonly abs: string
  readonly component: string
}

export interface UnsafeManagedPath {
  readonly path: string
  readonly component: string
}

export interface RemovalConflict {
  readonly path: string
  readonly component: string
}

export interface RemovalPlan {
  readonly removals: readonly PlannedRemoval[]
  readonly conflicts: readonly RemovalConflict[]
  readonly unsafePaths: readonly UnsafeManagedPath[]
}

export interface UntrackedComponentFiles {
  readonly component: string
  readonly files: readonly string[]
}

const IGNORED_UNTRACKED_NAMES = new Set([".DS_Store", "Thumbs.db"])

async function sha256Text(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

/**
 * Collect normalized project-relative paths owned by components in a lock map,
 * optionally excluding a set of component names.
 */
export function collectOwnedPaths(
  components: Readonly<Record<string, LockedComponent>>,
  exclude?: ReadonlySet<string>,
): Set<string> {
  const owned = new Set<string>()
  for (const name of Object.keys(components)) {
    if (!Object.hasOwn(components, name) || exclude?.has(name)) continue
    const comp = components[name]
    if (!comp) continue
    for (const f of comp.files) {
      const normalized = normalizeProjectRelPath(f.path)
      if (normalized !== null) owned.add(normalized)
    }
  }
  return owned
}

/**
 * Plan safe deletions for obsolete or removed lockfile entries without touching disk.
 *
 * - Skips any path still owned by another component in `ownedPaths`.
 * - Rejects paths outside `cwd`, symlinks, protected control files, and non-regular files.
 * - Ignores files already missing on disk (`ENOENT`).
 * - Flags locally modified files as conflicts unless `force` is set.
 */
export async function planFileRemovals(
  candidates: readonly RemovalCandidate[],
  opts: {
    readonly cwd: string
    readonly ownedPaths: ReadonlySet<string>
    readonly force: boolean
  },
): Promise<RemovalPlan> {
  const removals: PlannedRemoval[] = []
  const conflicts: RemovalConflict[] = []
  const unsafePaths: UnsafeManagedPath[] = []

  // Group candidates by normalized path so shared obsolete files are checked once
  // against every recorded lock hash.
  const grouped = new Map<string, { readonly component: string; readonly hashes: Set<string> }>()
  for (const candidate of candidates) {
    const normalized = normalizeProjectRelPath(candidate.path)
    if (normalized === null || isDeniedControlPath(normalized)) {
      unsafePaths.push({ path: candidate.path, component: candidate.component })
      continue
    }
    if (opts.ownedPaths.has(normalized)) continue
    const existing = grouped.get(normalized)
    if (existing) {
      existing.hashes.add(candidate.sha256)
    } else {
      grouped.set(normalized, {
        component: candidate.component,
        hashes: new Set([candidate.sha256]),
      })
    }
  }

  for (const [relPath, entry] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const abs = await resolveSafeProjectPath(opts.cwd, relPath)
    if (abs === null) {
      unsafePaths.push({ path: relPath, component: entry.component })
      continue
    }

    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(abs)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue
      unsafePaths.push({ path: relPath, component: entry.component })
      continue
    }

    if (st.isSymbolicLink() || !st.isFile()) {
      unsafePaths.push({ path: relPath, component: entry.component })
      continue
    }

    const contents = await readFile(abs, "utf8")
    const diskHash = await sha256Text(contents)
    const unmodified = entry.hashes.has(diskHash)
    if (!unmodified && !opts.force) {
      conflicts.push({ path: relPath, component: entry.component })
      continue
    }

    removals.push({ path: relPath, abs, component: entry.component })
  }

  return { removals, conflicts, unsafePaths }
}

/** Delete planned regular files via `unlink()` (never recursive) and return parent dirs. */
export async function unlinkPlannedRemovals(
  removals: readonly PlannedRemoval[],
): Promise<Set<string>> {
  const dirsToPrune = new Set<string>()
  for (const file of removals) {
    try {
      await unlink(file.abs)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err
    }
    dirsToPrune.add(dirname(file.abs))
  }
  return dirsToPrune
}

/**
 * Remove empty directories strictly inside `baseDir` (never `baseDir` itself,
 * never sibling directories, never following symlinks) using non-recursive `rmdir()`.
 */
export async function pruneEmptyDirs(
  dirs: Iterable<string>,
  cwd: string,
  baseDir: string,
): Promise<void> {
  const baseAbs = await resolveSafeProjectPath(cwd, baseDir)
  if (baseAbs === null) return
  const basePrefix = baseAbs.endsWith(sep) ? baseAbs : baseAbs + sep

  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    let cur = dir
    while (cur.startsWith(basePrefix)) {
      const st = await lstat(cur).catch(() => null)
      if (!st || st.isSymbolicLink() || !st.isDirectory()) break
      const entries = await readdir(cur).catch(() => null)
      if (!entries || entries.length > 0) break
      try {
        await rmdir(cur)
      } catch {
        break
      }
      cur = dirname(cur)
    }
  }
}

/** Unlink planned removals and prune empty parent directories under `baseDir`. */
export async function executeFileRemovals(
  removals: readonly PlannedRemoval[],
  opts: { readonly cwd: string; readonly baseDir: string },
): Promise<void> {
  const dirs = await unlinkPlannedRemovals(removals)
  await pruneEmptyDirs(dirs, opts.cwd, opts.baseDir)
}

/**
 * Detect untracked files sitting inside installed `<baseDir>/<component>/` directories.
 *
 * Only scans component subdirectories that already own at least one locked file under
 * `<baseDir>/<component>/`, so root-dropped components (like `agent-rules`) never scan `cwd`.
 * Never follows symlinks or deletes anything.
 */
export async function findUntrackedComponentFiles(
  cwd: string,
  baseDir: string,
  lock: HyperLock,
): Promise<readonly UntrackedComponentFiles[]> {
  const normalizedBase = normalizeProjectRelPath(baseDir)
  if (normalizedBase === null) return []

  const owned = collectOwnedPaths(lock.components)
  const results: UntrackedComponentFiles[] = []

  for (const name of Object.keys(lock.components).sort()) {
    if (!Object.hasOwn(lock.components, name)) continue
    const comp = lock.components[name]
    if (!comp) continue

    const compRelDir = posix.join(normalizedBase, name)
    const compPrefix = `${compRelDir}/`
    const hasScopedFiles = comp.files.some((f) => {
      const norm = normalizeProjectRelPath(f.path)
      return norm !== null && norm.startsWith(compPrefix)
    })
    if (!hasScopedFiles) continue

    const compAbsDir = await resolveSafeProjectPath(cwd, compRelDir)
    if (compAbsDir === null) continue
    const st = await lstat(compAbsDir).catch(() => null)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue

    const untracked: string[] = []
    await walkUntracked(compAbsDir, compRelDir, owned, untracked)
    if (untracked.length > 0) {
      untracked.sort((a, b) => a.localeCompare(b))
      results.push({ component: name, files: untracked })
    }
  }

  return results
}

async function walkUntracked(
  absDir: string,
  relDir: string,
  owned: ReadonlySet<string>,
  out: string[],
): Promise<void> {
  const entries = await readdir(absDir).catch(() => [])
  for (const entry of entries) {
    if (IGNORED_UNTRACKED_NAMES.has(entry)) continue
    const childAbs = resolve(absDir, entry)
    const childRel = posix.join(relDir, entry)
    const st = await lstat(childAbs).catch(() => null)
    if (!st || st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      await walkUntracked(childAbs, childRel, owned, out)
    } else if (st.isFile() && !owned.has(childRel)) {
      out.push(childRel)
    }
  }
}
