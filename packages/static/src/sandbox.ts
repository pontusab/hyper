/**
 * Root-sandboxed path resolution, symlink containment, and dotfile checks for `@hyper/static`.
 */

import type { Stats } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import { resolve, sep } from "node:path"

export type DotfilesPolicy = "deny" | "ignore" | "allow"
export type TargetCheckResult = "ok" | "outside" | "dotfile"

export interface StaticSandbox {
  readonly resolveSafe: (relativePath: string) => string | null
  readonly checkTarget: (absPath: string) => Promise<TargetCheckResult>
}

export function hasDotSegment(relativePath: string): boolean {
  let start = 0
  const len = relativePath.length
  while (start < len) {
    let end = len
    for (let i = start; i < len; i++) {
      const code = relativePath.charCodeAt(i)
      if (code === 47 /* '/' */ || code === 92 /* '\\' */) {
        end = i
        break
      }
    }
    if (end > start && relativePath.charCodeAt(start) === 46 /* '.' */) {
      return true
    }
    start = end + 1
  }
  return false
}

export async function statSafe(path: string): Promise<Stats | null> {
  try {
    return await stat(path)
  } catch {
    return null
  }
}

export function createSandbox(
  root: string,
  followSymlinks: boolean,
  dotfiles: DotfilesPolicy,
): StaticSandbox {
  const rootDir = resolve(root)
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : rootDir + sep

  // Cache resolved root only on success so a transient failure (e.g. root created
  // after boot) does not permanently poison symlink containment checks.
  let realRootPromise: Promise<string> | null = null
  const getRealRoot = (): Promise<string> => {
    if (realRootPromise === null) {
      const pending = realpath(rootDir).catch((err) => {
        if (realRootPromise === pending) realRootPromise = null
        throw err
      })
      realRootPromise = pending
    }
    return realRootPromise
  }

  const resolveSafe = (relativePath: string): string | null => {
    const abs = resolve(rootDir, relativePath)
    if (abs !== rootDir && !abs.startsWith(rootPrefix)) return null
    return abs
  }

  const checkTarget = async (absPath: string): Promise<TargetCheckResult> => {
    if (followSymlinks && dotfiles === "allow") return "ok"
    try {
      const [realRoot, realTarget] = await Promise.all([getRealRoot(), realpath(absPath)])
      const realPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep
      const insideRoot = realTarget === realRoot || realTarget.startsWith(realPrefix)
      if (!followSymlinks && !insideRoot) {
        return "outside"
      }
      if (dotfiles !== "allow" && realTarget.startsWith(realPrefix)) {
        if (hasDotSegment(realTarget.slice(realPrefix.length))) {
          return "dotfile"
        }
      }
      return "ok"
    } catch {
      return followSymlinks ? "ok" : "outside"
    }
  }

  return { resolveSafe, checkTarget }
}
