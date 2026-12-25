/**
 * `hyper diff [component...]` — inspect drift between local files and the
 * registry version of one or more components (or all installed components
 * when called with no arguments).
 *
 * Output per file:
 *   ok        local matches registry (after applying the user's alias)
 *   drift     local differs from registry — prints LCS unified hunks
 *   missing   file isn't installed locally
 */

import { type ParsedArgs, boolFlag, isJson } from "../args.ts"
import { readConfig, readLock } from "../config/index.ts"
import {
  createRegistryClient,
  readLocalFile,
  resolveTarget,
  rewriteFile,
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
  readonly status: "ok" | "drift" | "missing"
  readonly additions: number
  readonly deletions: number
}

export async function runDiff(args: ParsedArgs): Promise<number> {
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)
  const config = await readConfig()
  const client = createRegistryClient({
    url: config.registryUrl,
    offline: boolFlag(args.flags, "offline"),
  })

  let names = [...args.positional]
  if (names.length === 0) {
    const lock = await readLock()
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

    for (const f of component.files) {
      const resolved = resolveTarget(f, component.name, config.baseDir)
      const relPath = resolved.relPath
      const local = await readLocalFile(process.cwd(), config, component.name, f)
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
  }

  if (isJson(args.flags)) {
    console.log(JSON.stringify({ files: entries, driftCount: drift }, null, 2))
  } else if (!mode.quiet && entries.length > 1) {
    const okCount = entries.filter((e) => e.status === "ok").length
    console.log(
      `\n${s.dim("summary:")} ${s.green(`${okCount} clean`)}, ${drift > 0 ? s.yellow(`${drift} drifted/missing`) : s.dim("0 drifted")}`,
    )
  }

  return drift > 0 ? 1 : 0
}
