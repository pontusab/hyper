/**
 * `hyper diff [component...]` — inspect drift between local files and the
 * registry version of one or more components (or all installed components
 * when called with no arguments).
 *
 * Output per file:
 *   ok        local matches registry (after applying the user's alias)
 *   drift     local differs from registry — prints LCS unified hunks
 *   missing   file isn't installed locally
 *   obsolete  locked file on disk is no longer shipped by the registry
 */

import { lstat, readFile } from "node:fs/promises"
import { type ParsedArgs, boolFlag, isJson } from "../args.ts"
import { readConfig, readLock } from "../config/index.ts"
import {
  collectOwnedPaths,
  createRegistryClient,
  normalizeProjectRelPath,
  readLocalFile,
  resolveSafeProjectPath,
  resolveTarget,
  rewriteFile,
  sha256,
} from "../registry/index.ts"
import {
  computeDiff,
  createUI,
  formatDiffHunks,
  resolveMode,
  sanitizeTerminal,
  suggest,
} from "../ui/index.ts"

interface FileDiffEntry {
  readonly component: string
  readonly path: string
  readonly status: "ok" | "drift" | "missing" | "obsolete"
  readonly additions: number
  readonly deletions: number
  readonly modified?: boolean
}

export async function runDiff(args: ParsedArgs): Promise<number> {
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)
  const config = await readConfig()
  const lock = await readLock()
  const client = createRegistryClient({
    url: config.registryUrl,
    offline: boolFlag(args.flags, "offline"),
  })

  let names = [...args.positional]
  if (names.length === 0) {
    names = Object.keys(lock.components).sort()
    if (names.length === 0) {
      if (isJson(args.flags)) {
        console.log(JSON.stringify({ files: [], driftCount: 0 }))
      } else {
        ui.error("No components installed to diff", {
          hint: `Pass a component name (${ui.err.cmd("hyper diff core")}) or install one first (${ui.err.cmd("hyper add core")}).`,
        })
      }
      return 2
    }
  }

  const statOnly = boolFlag(args.flags, "stat")
  const full = boolFlag(args.flags, "full")
  const s = ui.out
  const cwd = process.cwd()

  let drift = 0
  const entries: FileDiffEntry[] = []

  for (const name of names) {
    const component = await client.getComponent(name).catch(() => null)
    if (!component) {
      const idx = await client.getIndex().catch(() => null)
      const suggestions = idx
        ? suggest(
            name,
            idx.components.map((c) => c.name),
          )
        : []
      if (isJson(args.flags)) {
        console.log(JSON.stringify({ error: `unknown component: ${name}`, suggestions }))
      } else {
        ui.error(`Unknown component: "${name}"`, {
          ...(suggestions.length > 0 && { suggestions }),
          hint: `Run ${ui.err.cmd("hyper list")} to see all available components.`,
        })
      }
      return 2
    }

    const subpathsByComponent = new Map<string, Readonly<Record<string, string>>>([
      [component.name, component.subpaths],
    ])
    const latestPaths = new Set<string>()

    for (const f of component.files) {
      const resolved = resolveTarget(f, component.name, config.baseDir)
      const relPath = resolved.relPath
      latestPaths.add(relPath)
      const local = await readLocalFile(cwd, config, component.name, f)
      if (local === null) {
        drift += 1
        entries.push({
          component: name,
          path: relPath,
          status: "missing",
          additions: 0,
          deletions: 0,
        })
        if (!isJson(args.flags)) {
          console.log(`${s.red("missing")}  ${sanitizeTerminal(relPath)}`)
        }
        continue
      }
      const expected = resolved.rewriteImports
        ? rewriteFile(f.contents, {
            alias: config.alias,
            targetPath: relPath,
            baseDir: config.baseDir,
            ...(config.runtime !== undefined && { runtime: config.runtime }),
            subpathsByComponent,
          })
        : f.contents
      if (local === expected) {
        entries.push({ component: name, path: relPath, status: "ok", additions: 0, deletions: 0 })
        if (!isJson(args.flags) && !mode.quiet) {
          console.log(`${s.green("ok")}       ${s.dim(sanitizeTerminal(relPath))}`)
        }
        continue
      }

      drift += 1
      const diff = computeDiff(expected, local)
      entries.push({
        component: name,
        path: relPath,
        status: "drift",
        additions: diff.additions,
        deletions: diff.deletions,
      })

      if (!isJson(args.flags)) {
        const stats = `${s.green(`+${diff.additions}`)} ${s.red(`-${diff.deletions}`)}`
        console.log(`${s.yellow("drift")}    ${s.bold(sanitizeTerminal(relPath))}  ${stats}`)
        if (!statOnly) {
          for (const line of formatDiffHunks(diff, s, full ? 10_000 : 40)) {
            console.log(`   ${line}`)
          }
        }
      }
    }

    // Surface locked files that the latest registry version no longer includes.
    if (Object.hasOwn(lock.components, name)) {
      const locked = lock.components[name]!
      const otherOwned = collectOwnedPaths(lock.components, new Set([name]))
      for (const lf of locked.files) {
        const oldRel = normalizeProjectRelPath(lf.path)
        if (oldRel === null || latestPaths.has(oldRel) || otherOwned.has(oldRel)) continue
        const abs = await resolveSafeProjectPath(cwd, oldRel)
        if (abs === null) continue
        const st = await lstat(abs).catch(() => null)
        if (!st || st.isSymbolicLink() || !st.isFile()) continue
        const contents = await readFile(abs, "utf8")
        const modified = (await sha256(contents)) !== lf.sha256
        const deletions = contents === "" ? 0 : contents.split("\n").length
        drift += 1
        entries.push({
          component: name,
          path: oldRel,
          status: "obsolete",
          additions: 0,
          deletions,
          modified,
        })
        if (!isJson(args.flags)) {
          const note = modified
            ? s.yellow("(removed in registry, edited locally)")
            : s.dim("(removed in registry)")
          console.log(`${s.red("obsolete")} ${s.bold(sanitizeTerminal(oldRel))}  ${note}`)
        }
      }
    }
  }

  if (isJson(args.flags)) {
    console.log(JSON.stringify({ files: entries, driftCount: drift }, null, 2))
  } else if (!mode.quiet && entries.length > 1) {
    const okCount = entries.filter((e) => e.status === "ok").length
    const obsoleteCount = entries.filter((e) => e.status === "obsolete").length
    const driftLabel =
      obsoleteCount > 0 ? `${drift} drifted/missing/obsolete` : `${drift} drifted/missing`
    console.log(
      `\n${s.dim("summary:")} ${s.green(`${okCount} clean`)}, ${drift > 0 ? s.yellow(driftLabel) : s.dim("0 drifted")}`,
    )
  }

  return drift > 0 ? 1 : 0
}
