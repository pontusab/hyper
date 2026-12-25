/**
 * `hyper update [component...]` — bump installed components to the
 * latest registry version.
 *
 * Flags:
 *   --check     Check for available updates without writing (exits 1 if updates exist)
 *   --dry-run   Preview updates without writing
 *   --force     Overwrite or remove locally edited files
 *   --yes, -y   Apply updates without confirmation prompt
 *   --json      Machine-readable JSON output
 */

import { type ParsedArgs, boolFlag, isJson } from "../args.ts"
import { readConfig, readLock, writeLock } from "../config/index.ts"
import {
  type ApplyOutcome,
  applyComponents,
  compareVersions,
  createRegistryClient,
} from "../registry/index.ts"
import { createUI, isCancel, resolveMode, sanitizeTerminal, suggest } from "../ui/index.ts"

export async function runUpdate(args: ParsedArgs): Promise<number> {
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)
  const config = await readConfig()
  const client = createRegistryClient({
    url: config.registryUrl,
    offline: boolFlag(args.flags, "offline"),
  })
  const lock = await readLock()

  const installed = Object.keys(lock.components).sort()
  if (installed.length === 0) {
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ error: "no components installed" }))
    } else {
      ui.error("No components installed in this project", {
        hint: `Run ${ui.err.cmd("hyper add core")} to install components first.`,
      })
    }
    return 2
  }

  const targets = args.positional.length > 0 ? args.positional : installed
  const force = boolFlag(args.flags, "force", "overwrite", "f", "o")
  const checkOnly = boolFlag(args.flags, "check")
  const dryRun = checkOnly || boolFlag(args.flags, "dry-run", "n")

  const sp = ui.spinner()
  if (mode.format === "human" && !mode.quiet) {
    sp.start("Checking for updates…")
  }

  const candidates: { name: string; from: string; to: string }[] = []
  const older: { name: string; installed: string; available: string }[] = []
  const missingTargets: string[] = []
  const fetchFailures: string[] = []

  for (const name of targets) {
    const cur = lock.components[name]
    if (!cur) {
      missingTargets.push(name)
      continue
    }
    const latest = await client.getComponent(name).catch(() => null)
    if (!latest) {
      fetchFailures.push(name)
      continue
    }
    const order = compareVersions(latest.version, cur.version)
    if (order < 0) {
      older.push({ name, installed: cur.version, available: latest.version })
    } else if (latest.version !== cur.version) {
      candidates.push({ name, from: cur.version, to: latest.version })
    }
  }
  sp.clear()

  for (const name of missingTargets) {
    if (!isJson(args.flags)) {
      ui.warn(`Not installed: "${name}"`)
      const s = suggest(name, installed)
      if (s.length > 0) {
        console.error(
          `   ${ui.err.dim("Did you mean:")} ${s.map((x) => ui.err.cyan(x)).join(", ")}?`,
        )
      }
    }
  }
  for (const name of fetchFailures) {
    if (!isJson(args.flags)) ui.warn(`Failed to fetch latest manifest for "${name}"`)
  }

  if (older.length > 0 && !isJson(args.flags)) {
    for (const o of older) {
      ui.warn(`Kept ${o.name} ${o.installed}: the registry offers the older ${o.available}`)
    }
    console.error(
      `   ${ui.err.dim(`If ${config.registryUrl} can't be reached, the CLI uses the copy it came with.`)}`,
    )
  }

  if (candidates.length === 0) {
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ updated: [], ...(older.length > 0 && { older }), dryRun }))
    } else if (older.length === 0 && fetchFailures.length === 0) {
      console.log(`${ui.out.green(ui.out.sym.ok)} Everything is up-to-date.`)
    }
    return 0
  }

  if (checkOnly) {
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ outdated: candidates, dryRun: true }, null, 2))
    } else {
      ui.table(
        ["component", "current", "latest"],
        candidates.map((c) => [ui.out.cyan(c.name), ui.out.dim(c.from), ui.out.green(c.to)]),
      )
      console.log(
        `\n${ui.out.yellow(`${candidates.length} update(s) available.`)} Run ${ui.out.cmd("hyper update")} to apply.`,
      )
    }
    return 1
  }

  if (mode.interactive && !dryRun && !mode.consent) {
    ui.table(
      ["component", "current", "latest"],
      candidates.map((c) => [ui.err.cyan(c.name), ui.err.dim(c.from), ui.err.green(c.to)]),
      { stream: process.stderr },
    )
    process.stderr.write("\n")
    const ok = await ui.confirm({
      message: `Apply ${candidates.length} component update(s)?`,
      initialValue: true,
    })
    if (isCancel(ok) || !ok) {
      ui.cancel("Update cancelled.")
      return isCancel(ok) ? 130 : 0
    }
  }

  let outcome: ApplyOutcome
  try {
    outcome = await applyComponents(
      candidates.map((c) => c.name),
      {
        cwd: process.cwd(),
        config,
        client,
        lock,
        force,
        dryRun,
      },
    )
  } catch (err) {
    const msg = (err as Error).message
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ error: msg }))
    } else {
      ui.error(msg)
    }
    return 1
  }

  if (outcome.conflicts.length > 0) {
    if (isJson(args.flags)) {
      console.log(
        JSON.stringify(
          {
            error: "conflicts",
            conflicts: outcome.conflicts,
            ...(dryRun && { dryRun: true }),
          },
          null,
          2,
        ),
      )
      return 1
    }
    ui.error("Update blocked by local modifications", {
      hint: `Inspect with ${ui.err.cmd("hyper diff")} or overwrite with ${ui.err.cmd("hyper update --force")}.`,
    })
    for (const c of outcome.conflicts) {
      const detail =
        c.reason === "obsolete-modified"
          ? `(${c.component} — edited, removed in new version)`
          : `(${c.component})`
      console.error(
        `  ${ui.err.yellow(ui.err.sym.warn)} ${sanitizeTerminal(c.path)}  ${ui.err.dim(detail)}`,
      )
    }
    return 1
  }

  if (!dryRun) await writeLock(outcome.lock)
  if (!isJson(args.flags)) for (const w of outcome.warnings) ui.warn(sanitizeTerminal(w))

  if (isJson(args.flags)) {
    console.log(
      JSON.stringify(
        {
          updated: candidates,
          written: outcome.written,
          removed: outcome.removed,
          ...(older.length > 0 && { older }),
          dryRun,
        },
        null,
        2,
      ),
    )
    return 0
  }

  const s = ui.out
  for (const c of candidates) {
    console.log(
      `  ${s.cyan(sanitizeTerminal(c.name))}  ${s.dim(sanitizeTerminal(c.from))} ${s.gray(s.sym.arrow)} ${s.green(sanitizeTerminal(c.to))}`,
    )
  }
  if (dryRun) {
    const previewItems = [
      ...outcome.written.map((w) => ({
        glyph: w.reason === "new" ? s.green("+") : s.yellow("~"),
        path: w.path,
      })),
      ...outcome.removed.map((r) => ({ glyph: s.red("-"), path: r.path })),
    ]
    for (const item of previewItems.slice(0, 30)) {
      console.log(`  ${item.glyph} ${sanitizeTerminal(item.path)}`)
    }
    if (previewItems.length > 30) {
      console.log(`  ${s.dim(`… (${previewItems.length - 30} more)`)}`)
    }
  }
  const tag = dryRun ? s.yellow("(dry-run) ") : ""
  const verb = dryRun ? "would be " : ""
  const removedSuffix =
    outcome.removed.length > 0 ? `, ${outcome.removed.length} obsolete file(s) ${verb}removed` : ""
  console.log(
    `\n${tag}${s.green(s.sym.ok)} ${candidates.length} component(s) updated, ${outcome.written.length} file(s) ${verb}written${removedSuffix}.`,
  )
  return 0
}
