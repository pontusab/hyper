/**
 * `hyper remove [component...]` (alias: `hyper rm`) — remove installed
 * registry components from the project and update `hyper.lock.json`.
 *
 * Refuses to remove a component that another installed component still
 * depends on, or whose files were edited (unless `--force` is passed).
 */

import { readFile, readdir, rm } from "node:fs/promises"
import { dirname, sep } from "node:path"
import { type ParsedArgs, boolFlag, isJson } from "../args.ts"
import { readConfig, readLock, writeLock } from "../config/index.ts"
import { createRegistryClient, resolveSafeProjectPath, sha256 } from "../registry/index.ts"
import { createUI, isCancel, resolveMode, suggest } from "../ui/index.ts"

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
  const filesToRemove: { readonly rel: string; readonly abs: string }[] = []
  const unsafePaths: { readonly path: string; readonly component: string }[] = []
  const edited: { path: string; component: string }[] = []
  for (const name of targets) {
    const entry = lock.components[name]!
    for (const f of entry.files) {
      const abs = await resolveSafeProjectPath(cwd, f.path)
      if (abs === null) {
        unsafePaths.push({ path: f.path, component: name })
        continue
      }
      filesToRemove.push({ rel: f.path, abs })
      const contents = await readFile(abs, "utf8").catch(() => null)
      if (contents !== null && (await sha256(contents)) !== f.sha256) {
        edited.push({ path: f.path, component: name })
      }
    }
  }

  if (unsafePaths.length > 0) {
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ error: "unsafe-lockfile-paths", paths: unsafePaths }, null, 2))
    } else {
      ui.error("Refusing to remove paths outside the project root", {
        detail: unsafePaths.map((p) => `${p.path} (${p.component})`).join(", "),
        hint: "Inspect hyper.lock.json for tampered or corrupted file paths.",
      })
    }
    return 1
  }

  if (edited.length > 0 && !force) {
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ error: "conflicts", conflicts: edited }, null, 2))
      return 1
    }
    ui.error("Remove blocked by local modifications", {
      hint: `Inspect with ${ui.err.cmd("hyper diff")} or delete them anyway with ${ui.err.cmd("hyper remove --force")}.`,
    })
    for (const f of edited) {
      console.error(
        `  ${ui.err.yellow(ui.err.sym.warn)} ${f.path}  ${ui.err.dim(`(${f.component})`)}`,
      )
    }
    return 1
  }

  if (mode.interactive && !dryRun && !mode.consent) {
    const ok = await ui.confirm({
      message: `Remove ${targets.join(", ")} (${filesToRemove.length} file(s))?`,
      initialValue: false,
    })
    if (isCancel(ok) || !ok) {
      ui.cancel("Nothing removed.")
      return isCancel(ok) ? 130 : 0
    }
  }

  const dirsToPrune = new Set<string>()
  if (!dryRun) {
    for (const file of filesToRemove) {
      await rm(file.abs, { force: true })
      dirsToPrune.add(dirname(file.abs))
    }
    // Clean up empty directories strictly under a symlink-safe baseDir inside cwd.
    const baseAbs = await resolveSafeProjectPath(cwd, config.baseDir)
    const basePrefix = baseAbs === null ? null : baseAbs.endsWith(sep) ? baseAbs : baseAbs + sep
    for (const dir of [...dirsToPrune].sort((a, b) => b.length - a.length)) {
      let cur = dir
      while (basePrefix !== null && cur.startsWith(basePrefix)) {
        const entries = await readdir(cur).catch(() => null)
        if (!entries || entries.length > 0) break
        await rm(cur, { recursive: true, force: true })
        cur = dirname(cur)
      }
    }

    const remaining = { ...lock.components }
    for (const name of targets) delete remaining[name]
    await writeLock({ ...lock, components: remaining }, cwd)
  }

  const removedRelPaths = filesToRemove.map((f) => f.rel)
  if (isJson(args.flags)) {
    console.log(JSON.stringify({ removed: targets, files: removedRelPaths, dryRun }, null, 2))
    return 0
  }

  const s = ui.out
  const tag = dryRun ? s.yellow("(dry-run) ") : ""
  console.log(`${tag}${s.green(s.sym.ok)} ${s.bold("removed:")} ${s.cyan(targets.join(", "))}`)
  for (const rel of removedRelPaths.slice(0, 25)) {
    console.log(`  ${s.red("-")} ${rel}`)
  }
  if (removedRelPaths.length > 25) {
    console.log(`  ${s.dim(`… (${removedRelPaths.length - 25} more)`)}`)
  }
  return 0
}
