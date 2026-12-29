/**
 * Peer-dependency validation, `package.json` gap detection, `bun add` installation,
 * and `.env.local` summary formatting shared by `hyper add` and `hyper update`.
 */

import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { type UI, isCancel, sanitizeTerminal } from "../ui/index.ts"
import type { ApplyOutcome } from "./apply.ts"
import { resolveSafeProjectPath } from "./rewrite.ts"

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

/**
 * Read package names already declared in `<cwd>/package.json` across all dependency blocks.
 * Returns `null` when `package.json` is absent or unreadable.
 */
export async function readInstalledPackageNames(cwd: string): Promise<ReadonlySet<string> | null> {
  try {
    const abs = await resolveSafeProjectPath(cwd, "package.json")
    if (abs === null) return null
    const raw = await readFile(abs, "utf8")
    const pkg = JSON.parse(raw) as unknown
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return null
    const record = pkg as Record<string, unknown>
    const names = new Set<string>()
    for (const key of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      const block = record[key]
      if (block && typeof block === "object" && !Array.isArray(block)) {
        for (const name of Object.keys(block as Record<string, unknown>)) names.add(name)
      }
    }
    return names
  } catch {
    return null
  }
}

export interface PartitionedPeerDeps {
  readonly valid: readonly (readonly [string, string])[]
  readonly invalid: readonly (readonly [string, string])[]
}

/**
 * Partition `peerDeps` into valid and invalid entries, optionally skipping packages
 * already present in `installed` (so `hyper update` only prompts for newly needed deps).
 */
export function partitionPeerDeps(
  peerDeps: Readonly<Record<string, string>>,
  installed?: ReadonlySet<string> | null,
): PartitionedPeerDeps {
  const valid: (readonly [string, string])[] = []
  const invalid: (readonly [string, string])[] = []
  for (const [k, v] of Object.entries(peerDeps)) {
    if (installed?.has(k)) continue
    if (isValidPeerDep(k, v)) valid.push([k, v])
    else invalid.push([k, v])
  }
  return { valid, invalid }
}

/** Format a copy-pasteable `bun add ...` command for validated peer specs. */
export function formatBunAddCommand(peers: readonly (readonly [string, string])[]): string {
  return `bun add ${peers.map(([k, v]) => formatShellPeerSpec(k, v)).join(" ")}`
}

/** Run `bun add -- <specs...>` in `cwd`, rejecting flag-like or control-char specs. */
export async function runBunAdd(cwd: string, specs: readonly string[]): Promise<boolean> {
  if (specs.length === 0 || specs.some((s) => s.startsWith("-") || /[\r\n\0]/.test(s))) {
    return false
  }
  return await new Promise<boolean>((res) => {
    const child = spawn("bun", ["add", "--", ...specs], { cwd, stdio: ["ignore", "pipe", "pipe"] })
    child.on("error", () => res(false))
    child.on("exit", (code) => res(code === 0))
  })
}

export interface PromptPeerInstallOptions {
  readonly cwd: string
  readonly ui: UI
  readonly installFlag: boolean
  readonly dryRun: boolean
}

/**
 * Warn on invalid specs, print a `run: bun add ...` hint in dry-run / non-interactive mode,
 * or install valid peer deps via `--install` / interactive confirmation.
 */
export async function handlePeerDepsInstall(
  partitioned: PartitionedPeerDeps,
  opts: PromptPeerInstallOptions,
): Promise<void> {
  const { cwd, ui, installFlag, dryRun } = opts
  if (partitioned.invalid.length > 0) {
    ui.warn(
      `Skipping invalid peer dependency spec(s): ${partitioned.invalid
        .map(([k, v]) => sanitizeTerminal(`${k}@${v}`))
        .join(", ")}`,
    )
  }
  if (partitioned.valid.length === 0) return

  if (dryRun || (!installFlag && !ui.mode.interactive)) {
    if (!ui.mode.quiet) {
      console.log(
        `\n  ${ui.out.dim("run:")}  ${ui.out.cmd(formatBunAddCommand(partitioned.valid))}`,
      )
    }
    return
  }

  const specs = partitioned.valid.map(([k, v]) => `${k}@${v}`)
  let shouldInstall = installFlag
  if (!shouldInstall && ui.mode.interactive) {
    const ans = await ui.confirm({
      message: `Install ${specs.join(", ")}?`,
      initialValue: true,
    })
    if (!isCancel(ans)) shouldInstall = ans
  }
  if (!shouldInstall) {
    if (!ui.mode.quiet) {
      console.log(
        `\n  ${ui.out.dim("run:")}  ${ui.out.cmd(formatBunAddCommand(partitioned.valid))}`,
      )
    }
    return
  }

  const isp = ui.spinner()
  isp.start("Installing peer dependencies…")
  const ok = await runBunAdd(cwd, specs)
  if (ok) {
    isp.stop("Installed peer dependencies")
  } else {
    isp.warn(`Install failed — run: ${formatBunAddCommand(partitioned.valid)}`)
  }
}

export interface PrintEnvVarOptions {
  readonly dryRun?: boolean
  /** When false, stay quiet if no new keys were added (avoids noise on routine updates). */
  readonly showPreservedOnly?: boolean
}

/** Print `.env.local` additions and preserved-key counts in human output mode. */
export function printEnvVarChanges(
  envVars: ApplyOutcome["envVars"],
  ui: UI,
  opts: PrintEnvVarOptions = {},
): void {
  if (ui.mode.quiet) return
  const s = ui.out
  const verb = opts.dryRun ? "would be added" : "added"
  if (envVars.added.length > 0) {
    console.log(
      `\n  ${s.dim("env:")}  ${envVars.added.length} key(s) ${verb} to ${s.cyan(envVars.path)}`,
    )
    for (const k of envVars.added) console.log(`    ${s.green("+")} ${sanitizeTerminal(k)}`)
  }
  if (envVars.preserved.length > 0 && (envVars.added.length > 0 || opts.showPreservedOnly)) {
    console.log(
      `  ${s.dim("env:")}  preserved ${envVars.preserved.length} existing key(s) in ${envVars.path}`,
    )
  }
}
