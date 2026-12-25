/**
 * `hyper add [component...]` — copy component source into the user's repo.
 *
 *   hyper add                      # interactive searchable component picker (TTY)
 *   hyper add cors                 # install cors + transitively required deps
 *   hyper add auth-jwt session     # install multiple
 *   hyper add --all                # install every component in the registry
 *   hyper add cors --info          # print readme + metadata, install nothing
 *   hyper add cors --view          # preview file contents (implies --dry-run)
 *   hyper add cors --diff          # preview unified diff (implies --dry-run)
 *   hyper add cors --force         # overwrite local edits (alias: --overwrite, -o)
 *   hyper add cors --dry-run       # preview without writing
 *   hyper add cors --install       # auto-install required peer deps via `bun add`
 */

import { lstat, readFile } from "node:fs/promises"
import { spawn } from "node:child_process"
import { type ParsedArgs, boolFlag, isJson } from "../args.ts"
import { readConfig, readLock, writeLock } from "../config/index.ts"
import {
  applyComponents,
  collectOwnedPaths,
  createRegistryClient,
  normalizeProjectRelPath,
  readLocalFile,
  resolveDeps,
  resolveSafeProjectPath,
  resolveTarget,
  rewriteFile,
  sha256,
} from "../registry/index.ts"
import { formatPerfLine } from "../registry/perf.ts"
import {
  CATEGORY_ORDER,
  type UI,
  categoryOf,
  computeDiff,
  createUI,
  formatDiffHunks,
  isCancel,
  resolveMode,
  sanitizeTerminal,
  shortHint,
  suggest,
} from "../ui/index.ts"

export async function runAdd(args: ParsedArgs): Promise<number> {
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)
  const config = await readConfig()
  const client = createRegistryClient({
    url: config.registryUrl,
    offline: boolFlag(args.flags, "offline"),
  })

  if (args.positional[0] === "list" || boolFlag(args.flags, "list")) {
    return await listComponents(client, args, ui)
  }

  let requested = [...args.positional]

  if (boolFlag(args.flags, "all", "a")) {
    const idx = await client.getIndex()
    requested = idx.components.map((c) => c.name)
  } else if (requested.length === 0) {
    if (!mode.interactive) {
      if (isJson(args.flags)) {
        console.log(JSON.stringify({ error: "missing component names" }))
      } else {
        ui.error("No components specified", {
          hint: `Run ${ui.err.cmd("hyper add <component>...")} or ${ui.err.cmd("hyper list")} to browse the registry.`,
        })
      }
      return 2
    }

    const sp = ui.spinner()
    sp.start("Loading components…")
    let index: Awaited<ReturnType<typeof client.getIndex>>
    try {
      index = await client.getIndex()
      sp.clear()
    } catch (err) {
      sp.fail(`Could not load registry catalog: ${(err as Error).message}`)
      return 1
    }

    const lock = await readLock()
    const installedSet = new Set(Object.keys(lock.components))

    // Sort options by category order, then alphabetically within each category.
    const sorted = [...index.components].sort((a, b) => {
      const ca = CATEGORY_ORDER.indexOf(categoryOf(a.name))
      const cb = CATEGORY_ORDER.indexOf(categoryOf(b.name))
      if (ca !== cb) return ca - cb
      return a.name.localeCompare(b.name)
    })

    ui.intro("hyper add")
    const picked = await ui.multiselect({
      message: "Add components",
      searchable: true,
      required: true,
      pageSize: 8,
      options: sorted.map((c) => ({
        value: c.name,
        label: `${c.title ?? c.name}${installedSet.has(c.name) ? " (installed)" : ""}`,
        hint: shortHint(c.description),
        group: categoryOf(c.name),
      })),
    })
    if (isCancel(picked)) {
      ui.cancel("No components added.")
      return 130
    }
    requested = picked
  }

  if (boolFlag(args.flags, "info")) {
    return await infoComponent(requested, client, args, ui)
  }

  if (boolFlag(args.flags, "view")) {
    return await viewComponents(requested, client, config, args, ui)
  }

  if (boolFlag(args.flags, "diff")) {
    return await previewDiff(requested, client, config, args, ui)
  }

  const lock = await readLock()
  const force = boolFlag(args.flags, "force", "overwrite", "o", "f")
  const dryRun = boolFlag(args.flags, "dry-run", "n")

  const sp = ui.spinner()
  if (mode.format === "human" && !mode.quiet) {
    sp.start(requested.length === 1 ? `Adding ${requested[0]}…` : "Adding components…")
  }

  let outcome: Awaited<ReturnType<typeof applyComponents>>
  try {
    outcome = await applyComponents(requested, {
      cwd: process.cwd(),
      config,
      client,
      lock,
      force,
      dryRun,
    })
    sp.clear()
  } catch (err) {
    sp.clear()
    const msg = (err as Error).message
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ error: msg }))
      return 1
    }
    const suggestions = await suggestComponentFromError(msg, client)
    ui.error(msg, {
      ...(suggestions.length > 0 && { suggestions }),
      hint: `Run ${ui.err.cmd("hyper list")} to see all available components.`,
    })
    return 1
  }

  if (outcome.conflicts.length > 0) {
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ error: "conflicts", conflicts: outcome.conflicts }, null, 2))
      return 1
    }
    ui.error("Local modifications conflict with registry files", {
      detail: `${outcome.conflicts.length} file(s) were edited locally since installation.`,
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
    const first = outcome.conflicts[0]?.component ?? requested[0] ?? "<component>"
    console.error(
      `\n  ${ui.err.dim("Inspect with:")} ${ui.err.cmd(`hyper diff ${first}`)}\n  ${ui.err.dim("Overwrite with:")} ${ui.err.cmd(`hyper add ${requested.join(" ")} --force`)}`,
    )
    return 1
  }

  const lockChanged =
    outcome.written.length > 0 ||
    outcome.removed.length > 0 ||
    outcome.components.some((c) => {
      const prev = lock.components[c.name]
      const next = outcome.lock.components[c.name]
      return prev?.version !== next?.version || prev?.files.length !== next?.files.length
    })
  if (!dryRun && lockChanged) {
    await writeLock(outcome.lock)
  }

  if (isJson(args.flags)) {
    const docsByComponent = collectDocs(outcome)
    console.log(
      JSON.stringify(
        {
          components: outcome.components.map((c) => ({
            name: c.name,
            version: c.version,
            ...(c.title !== undefined && { title: c.title }),
          })),
          written: outcome.written,
          removed: outcome.removed,
          unchanged: outcome.unchanged,
          peerDeps: outcome.peerDeps,
          optionalPeerDeps: outcome.optionalPeerDeps,
          envVars: outcome.envVars,
          docs: docsByComponent,
          warnings: outcome.warnings,
          dryRun,
        },
        null,
        2,
      ),
    )
    return 0
  }

  printOutcome(outcome, dryRun, config.alias, ui)

  // Offer or run peer dependency installation when required peer deps exist.
  const peers = Object.entries(outcome.peerDeps)
  if (!dryRun && peers.length > 0) {
    const invalidPeers = peers.filter(([k, v]) => !isValidPeerDep(k, v))
    const validPeers = peers.filter(([k, v]) => isValidPeerDep(k, v))
    if (invalidPeers.length > 0) {
      ui.warn(
        `Skipping invalid peer dependency spec(s): ${invalidPeers.map(([k, v]) => `${k}@${v}`).join(", ")}`,
      )
    }
    const specs = validPeers.map(([k, v]) => `${k}@${v}`)
    let shouldInstall = specs.length > 0 && boolFlag(args.flags, "install")
    if (specs.length > 0 && !shouldInstall && mode.interactive) {
      const ans = await ui.confirm({
        message: `Install ${specs.join(", ")}?`,
        initialValue: true,
      })
      if (!isCancel(ans)) shouldInstall = ans
    }
    if (shouldInstall && specs.length > 0) {
      const isp = ui.spinner()
      isp.start("Installing peer dependencies…")
      const ok = await runBunAdd(process.cwd(), specs)
      if (ok) isp.stop("Installed peer dependencies")
      else {
        const quoted = validPeers.map(([k, v]) => formatShellPeerSpec(k, v)).join(" ")
        isp.warn(`Install failed — run: bun add ${quoted}`)
      }
    }
  }

  return 0
}

async function suggestComponentFromError(
  msg: string,
  client: ReturnType<typeof createRegistryClient>,
): Promise<readonly string[]> {
  const m = msg.match(/component not found:\s*(\S+)/i)
  if (!m?.[1]) return []
  try {
    const idx = await client.getIndex()
    return suggest(
      m[1],
      idx.components.map((c) => c.name),
    )
  } catch {
    return []
  }
}

/** Map component name -> docs blurb, only for components that wrote files. */
function collectDocs(outcome: Awaited<ReturnType<typeof applyComponents>>): Record<string, string> {
  const touched = new Set(outcome.written.map((w) => w.component))
  const docs: Record<string, string> = {}
  for (const c of outcome.components) {
    if (c.docs && touched.has(c.name)) docs[c.name] = c.docs
  }
  return docs
}

async function listComponents(
  client: ReturnType<typeof createRegistryClient>,
  args: ParsedArgs,
  ui: UI,
): Promise<number> {
  const all = await client.listComponents()
  if (isJson(args.flags)) {
    console.log(JSON.stringify(all, null, 2))
    return 0
  }
  const rows = all.map((c) => [
    ui.out.cyan(c.name),
    c.title ?? "",
    ui.out.dim(c.version),
    c.description,
  ])
  ui.table(["name", "title", "version", "description"], rows)
  return 0
}

async function infoComponent(
  names: readonly string[],
  client: ReturnType<typeof createRegistryClient>,
  args: ParsedArgs,
  ui: UI,
): Promise<number> {
  for (const name of names) {
    const c = await client.getComponent(name).catch((err) => {
      return err as Error
    })
    if (c instanceof Error) {
      if (isJson(args.flags)) {
        console.log(JSON.stringify({ error: c.message }))
      } else {
        const suggestions = await suggestComponentFromError(c.message, client)
        ui.error(c.message, {
          ...(suggestions.length > 0 && { suggestions }),
          hint: `Run ${ui.err.cmd("hyper list")} to see all components.`,
        })
      }
      return 2
    }
    if (isJson(args.flags)) {
      console.log(JSON.stringify(c, null, 2))
      continue
    }
    const s = ui.out
    console.log(
      `${s.bold(s.cyan(c.name))}${s.dim(`@${c.version}`)}  ${s.dim(`[${categoryOf(c.name)}]`)}`,
    )
    console.log(
      c.title
        ? `${sanitizeTerminal(c.title)}: ${sanitizeTerminal(c.description)}`
        : sanitizeTerminal(c.description),
    )
    if (c.perf) {
      console.log(`\n${s.dim("perf:")}           ${formatPerfLine(c.perf)}`)
    }
    if (c.registryDeps.length > 0) {
      console.log(
        `${c.perf ? "" : "\n"}${s.dim("needs:")}          ${c.registryDeps.map((d) => sanitizeTerminal(d)).join(", ")}`,
      )
    }
    if (Object.keys(c.peerDeps).length > 0) {
      console.log(
        `${s.dim("peers:")}          ${Object.entries(c.peerDeps)
          .map(([k, v]) => `${sanitizeTerminal(k)}@${sanitizeTerminal(v)}`)
          .join(", ")}`,
      )
    }
    if (Object.keys(c.optionalPeerDeps).length > 0) {
      console.log(
        `${s.dim("optional peers:")} ${Object.entries(c.optionalPeerDeps)
          .map(([k, v]) => `${sanitizeTerminal(k)}@${sanitizeTerminal(v)}`)
          .join(", ")}`,
      )
    }
    if (c.envVars && Object.keys(c.envVars).length > 0) {
      console.log(`\n${s.dim("env vars (written to .env.local on install):")}`)
      for (const [k, v] of Object.entries(c.envVars)) {
        console.log(`  ${s.cyan(sanitizeTerminal(k))}=${s.dim(sanitizeTerminal(v))}`)
      }
    }
    console.log(`\n${s.dim(`files (${c.files.length}):`)}`)
    for (const f of c.files) console.log(`  ${s.dim(s.sym.dot)} ${sanitizeTerminal(f.path)}`)
    if (c.docs) {
      console.log(`\n${s.bold("Setup notes")}\n`)
      console.log(sanitizeTerminal(c.docs, { multiline: true }))
    }
    if (c.readme) {
      console.log(`\n${s.gray(s.sym.hline.repeat(60))}\n`)
      console.log(sanitizeTerminal(c.readme, { multiline: true }))
    }
  }
  return 0
}

async function viewComponents(
  names: readonly string[],
  client: ReturnType<typeof createRegistryClient>,
  config: Awaited<ReturnType<typeof readConfig>>,
  args: ParsedArgs,
  ui: UI,
): Promise<number> {
  let components: Awaited<ReturnType<typeof resolveDeps>>
  try {
    components = await resolveDeps(names, client)
  } catch (err) {
    ui.error((err as Error).message)
    return 1
  }
  const subpaths = new Map(components.map((c) => [c.name, c.subpaths]))
  const out: { component: string; path: string; contents: string }[] = []

  for (const c of components) {
    if (!names.includes(c.name)) continue
    for (const f of c.files) {
      const resolved = resolveTarget(f, c.name, config.baseDir)
      const rewritten = resolved.rewriteImports
        ? rewriteFile(f.contents, {
            alias: config.alias,
            targetPath: resolved.relPath,
            baseDir: config.baseDir,
            subpathsByComponent: subpaths,
          })
        : f.contents
      out.push({ component: c.name, path: resolved.relPath, contents: rewritten })
    }
  }

  if (isJson(args.flags)) {
    console.log(JSON.stringify(out, null, 2))
    return 0
  }
  const s = ui.out
  for (const item of out) {
    console.log(
      `${s.bold(s.cyan(sanitizeTerminal(item.path)))}  ${s.dim(`(${sanitizeTerminal(item.component)})`)}`,
    )
    console.log(s.gray(s.sym.hline.repeat(60)))
    console.log(sanitizeTerminal(item.contents, { multiline: true }))
  }
  return 0
}

async function previewDiff(
  names: readonly string[],
  client: ReturnType<typeof createRegistryClient>,
  config: Awaited<ReturnType<typeof readConfig>>,
  args: ParsedArgs,
  ui: UI,
): Promise<number> {
  let components: Awaited<ReturnType<typeof resolveDeps>>
  try {
    components = await resolveDeps(names, client)
  } catch (err) {
    ui.error((err as Error).message)
    return 1
  }
  const subpaths = new Map(components.map((c) => [c.name, c.subpaths]))
  const lock = await readLock()
  const cwd = process.cwd()
  const batchNames = new Set(components.map((c) => c.name))
  const plannedOwned = collectOwnedPaths(lock.components, batchNames)
  for (const c of components) {
    for (const f of c.files) {
      plannedOwned.add(resolveTarget(f, c.name, config.baseDir).relPath)
    }
  }
  const s = ui.out

  for (const c of components) {
    for (const f of c.files) {
      const resolved = resolveTarget(f, c.name, config.baseDir)
      const expected = resolved.rewriteImports
        ? rewriteFile(f.contents, {
            alias: config.alias,
            targetPath: resolved.relPath,
            baseDir: config.baseDir,
            subpathsByComponent: subpaths,
          })
        : f.contents
      const local = await readLocalFile(cwd, config, c.name, f)
      if (local === null) {
        console.log(`${s.green("+ new")}      ${sanitizeTerminal(resolved.relPath)}`)
        continue
      }
      if (local === expected) {
        console.log(`${s.dim("· same")}     ${s.dim(sanitizeTerminal(resolved.relPath))}`)
        continue
      }
      const d = computeDiff(local, expected)
      console.log(
        `${s.yellow("~ change")}   ${sanitizeTerminal(resolved.relPath)}  ${s.green(`+${d.additions}`)} ${s.red(`-${d.deletions}`)}`,
      )
      for (const line of formatDiffHunks(d, s, boolFlag(args.flags, "full") ? 10_000 : 40)) {
        console.log(`  ${line}`)
      }
    }
    if (Object.hasOwn(lock.components, c.name)) {
      for (const lf of lock.components[c.name]!.files) {
        const oldRel = normalizeProjectRelPath(lf.path)
        if (oldRel === null || plannedOwned.has(oldRel)) continue
        const abs = await resolveSafeProjectPath(cwd, oldRel)
        if (abs === null) continue
        const st = await lstat(abs).catch(() => null)
        if (!st || st.isSymbolicLink() || !st.isFile()) continue
        const contents = await readFile(abs, "utf8")
        const modified = (await sha256(contents)) !== lf.sha256
        console.log(
          `${s.red("- remove")}   ${sanitizeTerminal(oldRel)}${modified ? `  ${s.yellow("(edited locally)")}` : ""}`,
        )
      }
    }
  }
  return 0
}

function printOutcome(
  outcome: Awaited<ReturnType<typeof applyComponents>>,
  dryRun: boolean,
  alias: string,
  ui: UI,
): void {
  const s = ui.out
  const tag = dryRun ? s.yellow("(dry-run) ") : ""
  const componentNames = outcome.components.map((c) => c.name).join(", ")
  const newCount = outcome.written.filter((w) => w.reason === "new").length
  const updatedCount = outcome.written.filter((w) => w.reason === "updated").length
  const removedCount = outcome.removed.length
  const upToDateCount = outcome.unchanged.length

  if (ui.mode.quiet) {
    const removedPart = removedCount > 0 ? ` -${removedCount}` : ""
    console.log(
      `${dryRun ? "dry-run " : ""}${componentNames} (+${newCount} ~${updatedCount}${removedPart})`,
    )
    return
  }

  console.log(`${tag}${s.green(s.sym.ok)} Added ${s.cyan(componentNames)}`)
  if (dryRun) {
    const removedSummary = removedCount > 0 ? `, ${s.red(`${removedCount} removed`)}` : ""
    console.log(
      `  ${s.green(`${newCount} new`)}, ${s.yellow(`${updatedCount} updated`)}${removedSummary}, ${s.dim(`${upToDateCount} up-to-date`)}  ${s.dim(`(alias: ${alias})`)}`,
    )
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
  } else if (removedCount > 0) {
    console.log(`  ${s.dim(`removed ${removedCount} obsolete file(s)`)}`)
  }

  const peers = Object.entries(outcome.peerDeps).filter(([k, v]) => isValidPeerDep(k, v))
  const optionalPeers = Object.entries(outcome.optionalPeerDeps).filter(([k, v]) =>
    isValidPeerDep(k, v),
  )
  if (peers.length > 0 && (dryRun || !ui.mode.interactive)) {
    const cmd = `bun add ${peers.map(([k, v]) => formatShellPeerSpec(k, v)).join(" ")}`
    console.log(`\n  ${s.dim("run:")}  ${s.cmd(cmd)}`)
  }
  if (optionalPeers.length > 0) {
    console.log(
      `  ${s.dim("optional peers:")} ${optionalPeers.map(([k]) => sanitizeTerminal(k)).join(", ")}  ${s.dim("(install only if you use them)")}`,
    )
  }

  if (outcome.envVars.added.length > 0) {
    console.log(
      `\n  ${s.dim("env:")}  ${outcome.envVars.added.length} key(s) added to ${s.cyan(outcome.envVars.path)}`,
    )
    for (const k of outcome.envVars.added) console.log(`    ${s.green("+")} ${sanitizeTerminal(k)}`)
  }
  if (outcome.envVars.preserved.length > 0) {
    console.log(
      `  ${s.dim("env:")}  preserved ${outcome.envVars.preserved.length} existing key(s) in ${outcome.envVars.path}`,
    )
  }

  if (outcome.warnings.length > 0) {
    console.log()
    for (const w of outcome.warnings) ui.warn(sanitizeTerminal(w))
  }
}

const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const SEMVER_ATOM_RE =
  /^(?:\*|[v=<>~^]{0,2}[0-9xX*]+(?:\.[0-9xX*]+){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/
const DIST_TAG_RE = /^[a-z][a-z0-9._-]{0,63}$/

function isValidVersionRange(version: string): boolean {
  const trimmed = version.trim()
  if (trimmed.length === 0 || trimmed.length > 128) return false
  if (
    trimmed.startsWith("-") ||
    /[\r\n\0:/@\\'"`;$&(){}[\]<>?*]/.test(trimmed.replace(/[*<>]/g, ""))
  ) {
    return false
  }
  if (DIST_TAG_RE.test(trimmed)) return true
  const branches = trimmed.split("||")
  if (branches.length > 8) return false
  for (const branch of branches) {
    const tokens = branch.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0 || tokens.length > 4) return false
    for (const token of tokens) {
      if (!SEMVER_ATOM_RE.test(token)) return false
    }
  }
  return true
}

/** Quote a validated `name@version` peer spec when it contains shell-significant range chars. */
export function formatShellPeerSpec(name: string, version: string): string {
  const spec = `${name}@${version}`
  return /[\s|<>]/.test(spec) ? `'${spec}'` : spec
}

/** Validate an npm package name and semver range/dist-tag before passing to `bun add` or `package.json`. */
export function isValidPeerDep(name: string, version: string): boolean {
  if (name.length === 0 || name.length > 214) return false
  if (name === "__proto__" || name === "constructor" || name === "prototype") return false
  if (name.startsWith("-") || /\s/.test(name) || name.includes("..")) return false
  if (!NPM_PACKAGE_NAME_RE.test(name)) return false
  return isValidVersionRange(version)
}

async function runBunAdd(cwd: string, specs: readonly string[]): Promise<boolean> {
  if (specs.length === 0 || specs.some((s) => s.startsWith("-") || /[\r\n\0]/.test(s))) {
    return false
  }
  return await new Promise<boolean>((res) => {
    const child = spawn("bun", ["add", "--", ...specs], { cwd, stdio: ["ignore", "pipe", "pipe"] })
    child.on("error", () => res(false))
    child.on("exit", (code) => res(code === 0))
  })
}
