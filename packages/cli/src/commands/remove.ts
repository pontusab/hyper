/**
 * `hyper remove [component...]` (alias: `hyper rm`) — remove installed
 * registry components from the project and update `hyper.lock.json`.
 *
 * Refuses to remove a component that another installed component still
 * depends on, or whose files were edited (unless `--force` is passed).
 */

import { type ParsedArgs, boolFlag, isJson } from "../args.ts"
import { readConfig, readLock, writeLock } from "../config/index.ts"
import {
  type RemovalCandidate,
  collectOwnedPaths,
  createRegistryClient,
  executeFileRemovals,
  planFileRemovals,
} from "../registry/index.ts"
import { createUI, isCancel, resolveMode, sanitizeTerminal, suggest } from "../ui/index.ts"

export async function runRemove(args: ParsedArgs): Promise<number> {
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)
  const config = await readConfig()
  const lock = await readLock()
  const installed = Object.keys(lock.components).sort()

  if (installed.length === 0) {
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ removed: [], files: [] }))
    } else {
      ui.info("No registry components are currently installed.")
    }
    return 0
  }

  let targets = [...args.positional]

  if (targets.length === 0) {
    if (!mode.interactive) {
      if (isJson(args.flags)) {
        console.log(JSON.stringify({ error: "missing component names", installed }))
      } else {
        ui.error("No component specified to remove", {
          hint: `Installed: ${installed.join(", ")}. Run ${ui.err.cmd("hyper remove <component>")}.`,
        })
      }
      return 2
    }

    ui.intro("hyper remove")
    const picked = await ui.multiselect({
      message: "Remove components",
      searchable: true,
      required: true,
      pageSize: 8,
      options: installed.map((name) => ({
        value: name,
        label: name,
        hint: `v${lock.components[name]!.version}`,
      })),
    })
    if (isCancel(picked)) {
      ui.cancel("Nothing removed.")
      return 130
    }
    targets = picked
  }

  // Validate all targets are installed.
  const unknown = targets.filter((t) => !lock.components[t])
  if (unknown.length > 0) {
    const first = unknown[0]!
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ error: `not installed: ${unknown.join(", ")}`, installed }))
    } else {
      ui.error(`Component not installed: ${unknown.join(", ")}`, {
        suggestions: suggest(first, installed),
        hint: `Installed components: ${installed.join(", ")}`,
      })
    }
    return 2
  }

  const force = boolFlag(args.flags, "force", "f")
  const dryRun = boolFlag(args.flags, "dry-run", "n")
  const targetSet = new Set(targets)

  // Check reverse dependencies among remaining installed components.
  if (!force) {
    const client = createRegistryClient({ url: config.registryUrl, offline: true })
    const idx = await client.getIndex().catch(() => null)
    if (idx) {
      const depsByName = new Map(idx.components.map((c) => [c.name, c.registryDeps]))
      const blockers: { target: string; neededBy: string[] }[] = []
      for (const t of targets) {
        const neededBy = installed.filter(
          (other) => !targetSet.has(other) && (depsByName.get(other)?.includes(t) ?? false),
        )
        if (neededBy.length > 0) blockers.push({ target: t, neededBy })
      }
      if (blockers.length > 0) {
        if (isJson(args.flags)) {
          console.log(JSON.stringify({ error: "dependency-conflict", blockers }))
        } else {
          for (const b of blockers) {
            ui.error(`Cannot remove "${b.target}" — still required by ${b.neededBy.join(", ")}`, {
              hint: `Remove ${b.neededBy.join(" ")} too, or pass ${ui.err.cmd("--force")}.`,
            })
          }
        }
        return 1
      }
    }
  }

  const cwd = process.cwd()
  const remainingOwned = collectOwnedPaths(lock.components, targetSet)
  const candidates: RemovalCandidate[] = []
  for (const name of targets) {
    const entry = lock.components[name]!
    for (const f of entry.files) {
      candidates.push({ component: name, path: f.path, sha256: f.sha256 })
    }
  }

  const plan = await planFileRemovals(candidates, {
    cwd,
    ownedPaths: remainingOwned,
    force,
  })

  if (plan.unsafePaths.length > 0) {
    if (isJson(args.flags)) {
      console.log(
        JSON.stringify({ error: "unsafe-lockfile-paths", paths: plan.unsafePaths }, null, 2),
      )
    } else {
      ui.error("Refusing to remove protected or unsafe paths outside the project root", {
        detail: plan.unsafePaths.map((p) => `${p.path} (${p.component})`).join(", "),
        hint: "Inspect hyper.lock.json for tampered or corrupted file paths.",
      })
    }
    return 1
  }

  if (plan.conflicts.length > 0) {
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ error: "conflicts", conflicts: plan.conflicts }, null, 2))
      return 1
    }
    ui.error("Remove blocked by local modifications", {
      hint: `Inspect with ${ui.err.cmd("hyper diff")} or delete them anyway with ${ui.err.cmd("hyper remove --force")}.`,
    })
    for (const f of plan.conflicts) {
      console.error(
        `  ${ui.err.yellow(ui.err.sym.warn)} ${sanitizeTerminal(f.path)}  ${ui.err.dim(`(${f.component})`)}`,
      )
    }
    return 1
  }

  if (mode.interactive && !dryRun && !mode.consent) {
    const ok = await ui.confirm({
      message: `Remove ${targets.join(", ")} (${plan.removals.length} file(s))?`,
      initialValue: false,
    })
    if (isCancel(ok) || !ok) {
      ui.cancel("Nothing removed.")
      return isCancel(ok) ? 130 : 0
    }
  }

  if (!dryRun) {
    await executeFileRemovals(plan.removals, { cwd, baseDir: config.baseDir })
    const remaining = { ...lock.components }
    for (const name of targets) delete remaining[name]
    await writeLock({ ...lock, components: remaining }, cwd)
  }

  const removedRelPaths = plan.removals.map((f) => f.path)
  if (isJson(args.flags)) {
    console.log(JSON.stringify({ removed: targets, files: removedRelPaths, dryRun }, null, 2))
    return 0
  }

  const s = ui.out
  const tag = dryRun ? s.yellow("(dry-run) ") : ""
  console.log(`${tag}${s.green(s.sym.ok)} ${s.bold("removed:")} ${s.cyan(targets.join(", "))}`)
  for (const rel of removedRelPaths.slice(0, 25)) {
    console.log(`  ${s.red("-")} ${sanitizeTerminal(rel)}`)
  }
  if (removedRelPaths.length > 25) {
    console.log(`  ${s.dim(`… (${removedRelPaths.length - 25} more)`)}`)
  }
  return 0
}
