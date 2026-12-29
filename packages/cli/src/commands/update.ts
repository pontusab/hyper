/**
 * `hyper update [component...]` — bump installed components to the
 * latest registry version.
 *
 * Flags:
 *   --check     Check for available updates without writing (exits 1 if updates exist)
 *   --dry-run   Preview updates without writing
 *   --force     Overwrite or remove locally edited files
 *   --install   Auto-install any newly required peer dependencies via `bun add`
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
  handlePeerDepsInstall,
  partitionPeerDeps,
  printEnvVarChanges,
  readInstalledPackageNames,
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
  const installFlag = boolFlag(args.flags, "install")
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
    const allMissing = missingTargets.length > 0 && missingTargets.length === targets.length
    const hasFetchFailures = fetchFailures.length > 0
    if (isJson(args.flags)) {
      console.log(
        JSON.stringify({
          updated: [],
          ...(older.length > 0 && { older }),
          ...(missingTargets.length > 0 && { notInstalled: missingTargets }),
          ...(hasFetchFailures && { failed: fetchFailures }),
          dryRun,
        }),
      )
    } else if (older.length === 0 && !hasFetchFailures && missingTargets.length === 0) {
      console.log(`${ui.out.green(ui.out.sym.ok)} Everything is up-to-date.`)
    }
    return allMissing ? 2 : hasFetchFailures ? 1 : 0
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
    const firstConflict = outcome.conflicts[0]?.component
    const diffCmd = firstConflict ? `hyper diff ${sanitizeTerminal(firstConflict)}` : "hyper diff"
    ui.error("Update blocked by local modifications", {
      hint: `Inspect with ${ui.err.cmd(diffCmd)} or overwrite with ${ui.err.cmd("hyper update --force")}.`,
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

  const candidateNames = new Set(candidates.map((c) => c.name))
  const transitiveUpdated: { name: string; from: string; to: string }[] = []
  const addedDeps: { name: string; version: string }[] = []
  for (const c of outcome.components) {
    const prev = lock.components[c.name]
    const next = outcome.lock.components[c.name]
    if (!prev) {
      addedDeps.push({ name: c.name, version: next?.version ?? c.version })
    } else if (!candidateNames.has(c.name) && next && next.version !== prev.version) {
      transitiveUpdated.push({ name: c.name, from: prev.version, to: next.version })
    }
  }
  const allUpdated = [...candidates, ...transitiveUpdated]

  const installedPkgs = await readInstalledPackageNames(process.cwd())
  const missingPeers = partitionPeerDeps(outcome.peerDeps, installedPkgs)
  const missingPeerMap: Record<string, string> = Object.create(null)
  for (const [k, v] of missingPeers.valid) missingPeerMap[k] = v

  if (!dryRun) await writeLock(outcome.lock)
  if (!isJson(args.flags)) for (const w of outcome.warnings) ui.warn(sanitizeTerminal(w))

  if (isJson(args.flags)) {
    console.log(
      JSON.stringify(
        {
          updated: allUpdated,
          ...(addedDeps.length > 0 && { added: addedDeps }),
          written: outcome.written,
          removed: outcome.removed,
          ...(Object.keys(missingPeerMap).length > 0 && { missingPeerDeps: missingPeerMap }),
          ...(outcome.envVars.added.length > 0 && { envVars: outcome.envVars }),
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
  for (const c of transitiveUpdated) {
    console.log(
      `  ${s.cyan(sanitizeTerminal(c.name))}  ${s.dim(sanitizeTerminal(c.from))} ${s.gray(s.sym.arrow)} ${s.green(sanitizeTerminal(c.to))} ${s.dim("(dependency)")}`,
    )
  }
  for (const dep of addedDeps) {
    console.log(
      `  ${s.green("+")} ${s.cyan(sanitizeTerminal(dep.name))}  ${s.green(sanitizeTerminal(dep.version))} ${s.dim("(new dependency)")}`,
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

  const addedCount = outcome.written.filter((w) => w.reason === "new").length
  const updatedCount = outcome.written.filter((w) => w.reason === "updated").length
  const removedCount = outcome.removed.length
  const tag = dryRun ? s.yellow("(dry-run) ") : ""
  const verb = dryRun ? "would be " : ""
  const writeBreakdown: string[] = []
  if (addedCount > 0) writeBreakdown.push(`${addedCount} added`)
  if (updatedCount > 0) writeBreakdown.push(`${updatedCount} updated`)
  const writeSummary =
    writeBreakdown.length > 0
      ? `${outcome.written.length} file(s) ${verb}written (${writeBreakdown.join(", ")})`
      : `${outcome.written.length} file(s) ${verb}written`
  const removedSummary = removedCount > 0 ? `, ${removedCount} obsolete file(s) ${verb}removed` : ""
  const addedDepsSummary =
    addedDeps.length > 0
      ? `, ${addedDeps.length} new ${addedDeps.length === 1 ? "dependency" : "dependencies"} added`
      : ""

  console.log(
    `\n${tag}${s.green(s.sym.ok)} ${allUpdated.length} component(s) updated${addedDepsSummary}, ${writeSummary}${removedSummary}.`,
  )

  printEnvVarChanges(outcome.envVars, ui, { dryRun })

  // Surface optional peers only for newly pulled dependency components so existing projects stay quiet.
  if (addedDeps.length > 0 && !mode.quiet) {
    const addedSet = new Set(addedDeps.map((d) => d.name))
    const newOptional: Record<string, string> = Object.create(null)
    for (const c of outcome.components) {
      if (addedSet.has(c.name)) {
        for (const [k, v] of Object.entries(c.optionalPeerDeps)) newOptional[k] = v
      }
    }
    const missingOptional = partitionPeerDeps(newOptional, installedPkgs).valid
    if (missingOptional.length > 0) {
      console.log(
        `  ${s.dim("optional peers:")} ${missingOptional.map(([k]) => sanitizeTerminal(k)).join(", ")}  ${s.dim("(install only if you use them)")}`,
      )
    }
  }

  await handlePeerDepsInstall(missingPeers, {
    cwd: process.cwd(),
    ui,
    installFlag,
    dryRun,
  })

  return 0
}
