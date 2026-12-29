/**
 * `hyper init [template]` — scaffold a new Hyper app.
 *
 * Interactive in a TTY when options aren't fully specified; completely
 * non-interactive with `--yes` / `-y`, `--json`, in CI, or under an AI agent.
 *
 *   hyper init                                # interactive wizard (or minimal in CI)
 *   hyper init api --dir my-app               # direct scaffold
 *   hyper init production --dir my-app -y     # production starter, no prompts
 *   hyper init --add cors,openapi,auth-jwt    # include extra registry components
 *   hyper init --agent-rules --git            # include AI agent rules + git init
 *   hyper init --alias @hyper --base-dir src/hyper
 *   hyper init --no-components --no-install
 */

import { spawn } from "node:child_process"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { basename, dirname, relative, resolve } from "node:path"
import { type ParsedArgs, boolFlag, isJson, stringFlag } from "../args.ts"
import { printBanner } from "../banner.ts"
import {
  HYPER_RUNTIMES,
  type HyperRuntime,
  defaultConfig,
  patchTsConfig,
  readLock,
  writeConfig,
  writeLock,
} from "../config/index.ts"
import { applyComponents, createRegistryClient, rewriteFile } from "../registry/index.ts"
import {
  RUNTIME_CHOICES,
  TEMPLATES,
  renderTemplateFiles,
  templateSupportsRuntime,
} from "../templates.ts"
import { INIT_ADDON_PICKS, createUI, isCancel, resolveMode, suggest } from "../ui/index.ts"
import { isValidPeerDep } from "./add.ts"
import { readCliVersion } from "./version.ts"

function sanitizePkgName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return cleaned || "my-hyper-app"
}

function parseAddFlag(raw: string | boolean | undefined): string[] {
  if (typeof raw !== "string") return []
  return raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export async function runInit(args: ParsedArgs): Promise<number> {
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)
  const cliVersion = await readCliVersion()

  const explicitTemplate = stringFlag(args.flags, "template", "t") ?? args.positional[0]
  const explicitRuntime = stringFlag(args.flags, "runtime", "r")
  const explicitDir = stringFlag(args.flags, "dir", "d")
  const explicitAlias = stringFlag(args.flags, "alias")
  const explicitBaseDir = stringFlag(args.flags, "base-dir", "baseDir")
  const explicitAdd = parseAddFlag(args.flags.add ?? args.flags.components)
  const skipComponents = boolFlag(args.flags, "no-components")
  const skipInstall = boolFlag(args.flags, "no-install")
  const force = boolFlag(args.flags, "force", "overwrite")

  // Validate explicit runtime and template early (policy before presentation).
  if (explicitRuntime && !HYPER_RUNTIMES.includes(explicitRuntime as HyperRuntime)) {
    if (isJson(args.flags)) {
      console.log(
        JSON.stringify({
          error: `unknown runtime "${explicitRuntime}"`,
          available: HYPER_RUNTIMES,
        }),
      )
    } else {
      ui.error(`Unknown runtime "${explicitRuntime}"`, {
        suggestions: suggest(explicitRuntime, HYPER_RUNTIMES),
        hint: `Available runtimes: ${HYPER_RUNTIMES.join(", ")}`,
      })
    }
    return 2
  }

  if (explicitTemplate && !TEMPLATES[explicitTemplate]) {
    const available = Object.keys(TEMPLATES)
    if (isJson(args.flags)) {
      console.log(
        JSON.stringify({
          error: `unknown template "${explicitTemplate}"`,
          available,
        }),
      )
    } else {
      ui.error(`Unknown template "${explicitTemplate}"`, {
        suggestions: suggest(explicitTemplate, available),
        hint: `Available templates: ${available.join(", ")}`,
      })
    }
    return 2
  }

  if (
    explicitTemplate &&
    explicitRuntime &&
    !templateSupportsRuntime(TEMPLATES[explicitTemplate]!, explicitRuntime as HyperRuntime)
  ) {
    const msg = `Template "${explicitTemplate}" only supports: ${TEMPLATES[explicitTemplate]!.runtimes!.join(", ")}`
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ error: msg }))
    } else {
      ui.error(msg)
    }
    return 2
  }

  printBanner(cliVersion, {
    json: mode.format === "json",
    quiet: mode.quiet,
    color: mode.colorStderr,
  })

  if (mode.format === "human" && !mode.quiet) {
    ui.intro("hyper init")
  }

  // Decide whether to run interactive prompts.
  // If user passed `--yes` / CI / agent / non-TTY, never prompt.
  const canPrompt = mode.interactive

  // 1. Target directory
  let targetDir = explicitDir ?? "."
  if (!explicitDir && !explicitTemplate && canPrompt) {
    const answer = await ui.text({
      message: "Where should it live?",
      placeholder: "./my-hyper-app",
      initialValue: "./my-hyper-app",
      validate: (v) => (v.trim().length === 0 ? "Please enter a directory path." : undefined),
    })
    if (isCancel(answer)) {
      ui.cancel("Setup cancelled.")
      return 130
    }
    targetDir = answer.trim()
  }

  // 2. Runtime selection
  let runtime: HyperRuntime = (explicitRuntime as HyperRuntime | undefined) ?? "bun"
  if (!explicitRuntime && !explicitTemplate && canPrompt) {
    const choice = await ui.select({
      message: "Pick a runtime",
      initialValue: "bun",
      options: RUNTIME_CHOICES.map((r) => ({
        value: r.value,
        label: r.label,
        hint: r.hint,
      })),
    })
    if (isCancel(choice)) {
      ui.cancel("Setup cancelled.")
      return 130
    }
    runtime = choice as HyperRuntime
  }

  // 3. Template selection
  let templateName = explicitTemplate ?? "minimal"
  if (!explicitTemplate && canPrompt) {
    const compatible = Object.values(TEMPLATES).filter((t) => templateSupportsRuntime(t, runtime))
    const choice = await ui.select({
      message: "Pick a template",
      initialValue: "api",
      options: compatible.map((t) => ({
        value: t.name,
        label: t.label,
        hint: t.description,
      })),
    })
    if (isCancel(choice)) {
      ui.cancel("Setup cancelled.")
      return 130
    }
    templateName = choice
  }

  const template = TEMPLATES[templateName]!

  // 3. Optional extra components (only in interactive mode when neither --add nor --no-components given)
  let extraComponents = [...explicitAdd]
  if (canPrompt && !skipComponents && explicitAdd.length === 0 && !explicitTemplate) {
    const alreadyInTemplate = new Set(template.components)
    const picks = INIT_ADDON_PICKS.filter((p) => !alreadyInTemplate.has(p.name))
    if (picks.length > 0) {
      // Titles come from the bundled snapshot, so the prompt never waits on the network.
      const known = await createRegistryClient({ offline: true })
        .listComponents()
        .catch(() => [])
      const titles = new Map(known.map((c) => [c.name, c.title]))
      const selected = await ui.multiselect({
        message: "Add components",
        searchable: true,
        required: false,
        pageSize: 7,
        options: picks.map((p) => ({
          value: p.name,
          label: titles.get(p.name) ?? p.name,
          hint: p.hint,
        })),
      })
      if (isCancel(selected)) {
        ui.cancel("Setup cancelled.")
        return 130
      }
      extraComponents = selected
    }
  }

  // 4. AI agent rules
  let includeAgentRules = boolFlag(args.flags, "agent-rules", "with-agent-rules")
  const explicitNoAgentRules = boolFlag(args.flags, "no-agent-rules")
  if (
    canPrompt &&
    !skipComponents &&
    !includeAgentRules &&
    !explicitNoAgentRules &&
    !explicitTemplate
  ) {
    const ans = await ui.confirm({
      message: "Add AGENTS.md for AI agents?",
      initialValue: true,
    })
    if (isCancel(ans)) {
      ui.cancel("Setup cancelled.")
      return 130
    }
    includeAgentRules = ans
  }

  // 5. Git initialization
  let initGit = boolFlag(args.flags, "git")
  const explicitNoGit = boolFlag(args.flags, "no-git")
  if (canPrompt && !initGit && !explicitNoGit && !explicitTemplate) {
    const ans = await ui.confirm({
      message: "Initialize git?",
      initialValue: true,
    })
    if (isCancel(ans)) {
      ui.cancel("Setup cancelled.")
      return 130
    }
    initGit = ans
  }

  const cwd = resolve(process.cwd(), targetDir)
  await mkdir(cwd, { recursive: true })

  const appName = sanitizePkgName(basename(cwd))
  const alias = explicitAlias ?? "@hyper"
  const baseDir = explicitBaseDir ?? "src/hyper"

  // Write template files
  const filesToWrite = renderTemplateFiles(template, runtime)
  const writtenFiles: string[] = []
  for (const [rel, contents] of Object.entries(filesToWrite)) {
    const abs = resolve(cwd, rel)
    if (!force && (await pathExists(abs))) continue // never clobber existing files without --force
    await mkdir(dirname(abs), { recursive: true })
    let final = contents.replaceAll("__HYPER_CLI_VERSION__", cliVersion)
    if (
      rel === "package.json" ||
      rel === "wrangler.jsonc" ||
      rel === "README.md" ||
      rel === "src/app.ts" ||
      rel === "src/web/index.html"
    ) {
      final = final.replaceAll("my-hyper-app", appName)
    }
    if ((rel.endsWith(".ts") || rel.endsWith(".tsx")) && alias !== "@hyper") {
      final = rewriteFile(final, {
        alias,
        targetPath: rel,
        baseDir,
        runtime,
        subpathsByComponent: new Map(),
      })
    }
    await writeFile(abs, final)
    writtenFiles.push(abs)
  }

  const config = defaultConfig({
    alias,
    baseDir,
    ...(runtime !== "bun" && { runtime }),
  })
  await writeConfig(config, cwd)
  await patchTsConfig(config.alias, config.baseDir, cwd)

  if (mode.format === "human" && !mode.quiet) {
    const tag = runtime === "bun" ? template.name : `${template.name}, ${runtime}`
    ui.step(`Created ${ui.err.cyan(formatDisplayDir(cwd))} ${ui.err.dim(`(${tag})`)}`)
  }

  // Auto-install template + selected components
  let componentsInstalled: string[] = []
  let installPeerDeps: Record<string, string> = {}
  if (!skipComponents) {
    const requested = [...new Set([...template.components, ...extraComponents])]
    if (includeAgentRules && !requested.includes("agent-rules")) {
      requested.push("agent-rules")
    }
    const sp = ui.spinner()
    sp.start("Adding components…")
    try {
      const client = createRegistryClient({
        url: config.registryUrl,
        offline: boolFlag(args.flags, "offline"),
      })
      const lock = await readLock(cwd)
      const outcome = await applyComponents(requested, {
        cwd,
        config,
        client,
        lock,
        force,
        dryRun: false,
      })
      if (outcome.conflicts.length > 0) {
        const paths = outcome.conflicts.map((c) => c.path).join(", ")
        throw new Error(
          `these files already exist and differ: ${paths}. Pass --force to replace them`,
        )
      }
      await writeLock(outcome.lock, cwd)
      componentsInstalled = outcome.components.map((c) => c.name)
      installPeerDeps = outcome.peerDeps as Record<string, string>
      sp.stop(`Added ${componentsInstalled.join(", ")}`)
    } catch (err) {
      sp.fail(`Failed to install components: ${(err as Error).message}`)
      if (isJson(args.flags)) {
        console.log(JSON.stringify({ error: (err as Error).message }))
      }
      return 1
    }
  }

  if (Object.keys(installPeerDeps).length > 0) {
    await mergePackageJsonDeps(cwd, installPeerDeps)
  }

  // Optional git init
  let gitInitialized = false
  if (initGit && !(await pathExists(resolve(cwd, ".git")))) {
    gitInitialized = await runGitInit(cwd)
    if (!gitInitialized) ui.warn("`git init` did not succeed — run it manually")
  }

  // Run bun install
  let installRan = false
  if (!skipInstall) {
    const sp = ui.spinner()
    sp.start("Installing dependencies…")
    installRan = await runBunInstall(cwd, mode.interactive && mode.colorStderr)
    if (installRan) {
      sp.stop("Installed dependencies")
    } else {
      sp.warn("`bun install` did not succeed — run it manually inside the project")
    }
  }

  if (isJson(args.flags)) {
    console.log(
      JSON.stringify(
        {
          name: appName,
          template: template.name,
          runtime,
          cwd,
          alias,
          baseDir,
          files: writtenFiles,
          components: componentsInstalled,
          componentsInstalled: componentsInstalled.length,
          peerDeps: installPeerDeps,
          gitInitialized,
          installRan,
        },
        null,
        2,
      ),
    )
    return 0
  }

  if (mode.quiet) {
    console.log(cwd)
    return 0
  }

  const relDir = formatDisplayDir(cwd)
  const nextLines: string[] = []
  if (relDir !== ".") {
    nextLines.push(`${ui.err.cyan(`cd ${relDir}`)}`)
  }
  if (!installRan) {
    nextLines.push(`${ui.err.cyan("bun install")}`)
  }
  if (runtime === "cloudflare") {
    nextLines.push(
      `${ui.err.cyan("bun run dev")}     ${ui.err.dim("# local Workers dev via wrangler")}`,
    )
    nextLines.push(
      `${ui.err.cyan("bun run deploy")}  ${ui.err.dim("# deploy to Cloudflare Workers")}`,
    )
  } else if (runtime === "node") {
    nextLines.push(`${ui.err.cyan("bun run dev")}     ${ui.err.dim("# start Node.js dev server")}`)
    nextLines.push(`${ui.err.cyan("bun run build")}   ${ui.err.dim("# bundle for Node.js")}`)
  } else {
    nextLines.push(`${ui.err.cyan("bun run dev")}     ${ui.err.dim("# start with hot reload")}`)
  }
  nextLines.push(`${ui.err.cyan("bunx hyper add")}  ${ui.err.dim("# browse components")}`)
  if (template.name === "ai" || template.name === "production") {
    nextLines.push("")
    nextLines.push(`${ui.err.dim("API docs")}  ${ui.err.underline("http://localhost:3000/docs")}`)
  }

  ui.note(nextLines, "Next steps")
  ui.outro("Ready.")
  return 0
}

function formatDisplayDir(abs: string): string {
  const rel = relative(process.cwd(), abs)
  if (!rel || rel === ".") return "."
  return rel.startsWith("..") ? abs : rel
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

async function mergePackageJsonDeps(
  cwd: string,
  peerDeps: Readonly<Record<string, string>>,
): Promise<void> {
  const path = resolve(cwd, "package.json")
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch {
    return
  }
  const pkg = JSON.parse(raw) as { dependencies?: Record<string, string> }
  const merged: Record<string, string> = Object.create(null)
  for (const [k, v] of Object.entries(peerDeps)) {
    if (isValidPeerDep(k, v)) merged[k] = v
  }
  for (const [k, v] of Object.entries(pkg.dependencies ?? {})) {
    if (k !== "__proto__" && k !== "constructor" && k !== "prototype") merged[k] = v
  }
  pkg.dependencies = { ...merged }
  await writeFile(path, `${JSON.stringify(pkg, null, 2)}\n`)
}

async function runBunInstall(cwd: string, capture: boolean): Promise<boolean> {
  return await new Promise<boolean>((res) => {
    const child = spawn("bun", ["install"], {
      cwd,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    })
    let stderr = ""
    if (capture) {
      child.stderr?.on("data", (b) => {
        stderr += b.toString()
      })
    }
    child.on("error", () => res(false))
    child.on("exit", (code) => {
      if (code !== 0 && capture && stderr.trim()) {
        process.stderr.write(`\n${stderr.trim()}\n`)
      }
      res(code === 0)
    })
  })
}

async function runGitInit(cwd: string): Promise<boolean> {
  return await new Promise<boolean>((res) => {
    const child = spawn("git", ["init", "-q"], { cwd, stdio: "ignore" })
    child.on("error", () => res(false))
    child.on("exit", (code) => res(code === 0))
  })
}
