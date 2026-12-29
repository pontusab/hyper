#!/usr/bin/env bun
/**
 * Ensures every registry component whose published files changed since a base
 * git ref also bumped its `version` in `package.json` / `manifest.json`.
 *
 * Usage:
 *   bun run registry:versions                  # compares against origin/main (or GITHUB_BASE_REF)
 *   bun run registry:versions --base v1.7.0    # compares against an explicit git ref
 */

import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

const ROOT = resolve(import.meta.dir, "..")
const SKIP_PACKAGES = new Set(["cli", "create-hyper"])
const TEST_SEGMENTS = new Set(["__tests__", "__bench__", "__fuzz__"])
const TEST_SUFFIXES = [".test.ts", ".test-d.ts", ".bench.ts", ".fuzz.test.ts", ".fuzz.ts"]

function runGit(args: readonly string[]): { ok: boolean; stdout: string } {
  const proc = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" })
  return { ok: proc.exitCode === 0, stdout: proc.stdout.toString().trim() }
}

function resolveBaseRef(): string | null {
  const idx = process.argv.indexOf("--base")
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1]!
  const ghBase = process.env.GITHUB_BASE_REF
  if (ghBase) {
    for (const candidate of [`origin/${ghBase}`, ghBase]) {
      if (runGit(["rev-parse", "--verify", "--quiet", candidate]).ok) return candidate
    }
  }
  for (const candidate of ["origin/main", "main"]) {
    if (runGit(["rev-parse", "--verify", "--quiet", candidate]).ok) return candidate
  }
  return null
}

/** Map a repo-relative path to its registry component manifest path if it is a published file. */
export function publishedComponentForPath(
  relPath: string,
): { readonly name: string; readonly manifestPath: string } | null {
  const pkgMatch = /^packages\/([^/]+)\/src\/(.+)$/.exec(relPath)
  if (pkgMatch?.[1] && pkgMatch[2]) {
    const name = pkgMatch[1]
    const rest = pkgMatch[2]
    if (SKIP_PACKAGES.has(name)) return null
    if (!rest.endsWith(".ts")) return null
    const segments = rest.split("/")
    if (segments.some((s) => TEST_SEGMENTS.has(s))) return null
    if (TEST_SUFFIXES.some((s) => rest.endsWith(s))) return null
    return { name, manifestPath: `packages/${name}/package.json` }
  }

  const handMatch = /^packages\/cli\/registry-sources\/([^/]+)\/files\/.+$/.exec(relPath)
  if (handMatch?.[1]) {
    const name = handMatch[1]
    return {
      name,
      manifestPath: `packages/cli/registry-sources/${name}/manifest.json`,
    }
  }

  return null
}

async function readVersionFromDisk(manifestPath: string): Promise<string | null> {
  try {
    const raw = await readFile(resolve(ROOT, manifestPath), "utf8")
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : null
  } catch {
    return null
  }
}

function readVersionAtRef(ref: string, manifestPath: string): string | null {
  const res = runGit(["show", `${ref}:${manifestPath}`])
  if (!res.ok || !res.stdout) return null
  try {
    const parsed = JSON.parse(res.stdout) as { version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : null
  } catch {
    return null
  }
}

async function main(): Promise<void> {
  const base = resolveBaseRef()
  if (base === null) {
    console.log("registry:versions: no base ref available, skipping.")
    return
  }

  const diffRes = runGit(["diff", "--name-only", `${base}...HEAD`])
  if (!diffRes.ok) {
    console.error(`registry:versions: failed to diff against ${base}`)
    process.exit(1)
  }

  // Also include uncommitted working-tree changes when run locally.
  const workRes = runGit(["diff", "--name-only"])
  const stagedRes = runGit(["diff", "--cached", "--name-only"])
  const paths = new Set(
    [diffRes.stdout, workRes.stdout, stagedRes.stdout]
      .join("\n")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
  )

  const touched = new Map<string, string>()
  for (const p of paths) {
    const comp = publishedComponentForPath(p)
    if (comp) touched.set(comp.name, comp.manifestPath)
  }

  if (touched.size === 0) {
    console.log(`registry:versions: ok (no published component files changed since ${base})`)
    return
  }

  const missingBumps: string[] = []
  for (const [name, manifestPath] of [...touched.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const baseVer = readVersionAtRef(base, manifestPath)
    if (baseVer === null) continue // Net-new component
    const curVer = await readVersionFromDisk(manifestPath)
    if (curVer === null) continue // Removed component
    if (curVer === baseVer) {
      missingBumps.push(`  - ${name} (${manifestPath} is still ${curVer})`)
    }
  }

  if (missingBumps.length > 0) {
    console.error(
      `registry:versions: published files changed since ${base} without bumping version:\n${missingBumps.join("\n")}\n\nBump \`version\` so \`hyper update\` detects the change.`,
    )
    process.exit(1)
  }

  console.log(
    `registry:versions: ok (${touched.size} changed component${touched.size === 1 ? "" : "s"} bumped since ${base})`,
  )
}

if (import.meta.main) {
  await main()
}
