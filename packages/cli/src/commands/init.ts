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
import { defaultConfig, patchTsConfig, readLock, writeConfig, writeLock } from "../config/index.ts"
import { applyComponents, createRegistryClient } from "../registry/index.ts"
import { TEMPLATES } from "../templates.ts"
import { INIT_ADDON_PICKS, createUI, isCancel, resolveMode, suggest } from "../ui/index.ts"

async function readOwnVersion(): Promise<string> {
  try {
    const url = new URL("../../package.json", import.meta.url)
    const raw = await readFile(url, "utf8")
    const v = (JSON.parse(raw) as { version?: string }).version
    if (typeof v === "string" && v.length > 0) return v
  } catch {
    // Fallback when package.json cannot be read (e.g. standalone binary).
  }
  return "latest"
}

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
  const cliVersion = await readOwnVersion()

  const explicitTemplate = stringFlag(args.flags, "template", "t") ?? args.positional[0]
  const explicitDir = stringFlag(args.flags, "dir", "d")
  const explicitAlias = stringFlag(args.flags, "alias")
  const explicitBaseDir = stringFlag(args.flags, "base-dir", "baseDir")
  const explicitAdd = parseAddFlag(args.flags.add ?? args.flags.components)
  const skipComponents = boolFlag(args.flags, "no-components")
  const skipInstall = boolFlag(args.flags, "no-install")
  const force = boolFlag(args.flags, "force", "overwrite")

  // Validate explicit template early (policy before presentation).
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

  printBanner(cliVersion, {
    json: mode.format === "json",
    quiet: mode.quiet,
    color: mode.colorStderr,
  })

  if (mode.format === "human" && !mode.quiet) {
    ui.intro("hyper init", `v${cliVersion}`)
  }

  // Decide whether to run interactive prompts.
  // If user passed `--yes` / CI / agent / non-TTY, never prompt.
  const canPrompt = mode.interactive

  // 1. Target directory
  let targetDir = explicitDir ?? "."
  if (!explicitDir && !explicitTemplate && canPrompt) {
    const answer = await ui.text({
      message: "Where should we create your Hyper app?",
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

  // 2. Template selection
  let templateName = explicitTemplate ?? "minimal"
  if (!explicitTemplate && canPrompt) {
    const choice = await ui.select({
      message: "Which template would you like to start with?",
      initialValue: "api",
      options: Object.values(TEMPLATES).map((t) => ({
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
        message: "Add extra components now? (optional — press Enter to skip)",
        searchable: true,
        required: false,
        pageSize: 10,
        options: picks.map((p) => ({
          value: p.name,
          label: titles.get(p.name) ?? p.name,
          hint: `${p.name} · ${p.hint}`,
          group: p.group,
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
      message: "Include AI agent rules (AGENTS.md + .grok/rules/hyper.md)?",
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
      message: "Initialize a new git repository?",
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
  const writtenFiles: string[] = []
  for (const [rel, contents] of Object.entries(template.files)) {
    const abs = resolve(cwd, rel)
    if (!force && (await pathExists(abs))) continue // never clobber existing files without --force
    await mkdir(dirname(abs), { recursive: true })
    let final = contents.replaceAll("__HYPER_CLI_VERSION__", cliVersion)
    if (rel === "package.json" || rel === "README.md" || rel === "src/app.ts") {
      final = final.replaceAll("my-hyper-app", appName)
    }
    if (rel === "src/app.ts" && alias !== "@hyper") {
      final = final.replaceAll('"@hyper/', `"${alias}/`)
    }
    await writeFile(abs, final)
    writtenFiles.push(abs)
  }

  const config = defaultConfig({ alias, baseDir })
  await writeConfig(config, cwd)
  await patchTsConfig(config.alias, config.baseDir, cwd)

  if (mode.format === "human" && !mode.quiet) {
    ui.step(
      `Scaffolded ${ui.err.bold(template.name)} template in ${ui.err.cyan(formatDisplayDir(cwd))} ${ui.err.dim(`(${writtenFiles.length} files)`)}`,
    )
  }

  // Auto-install template + selected components
  let componentsInstalled: string[] = []
  let installPeerDeps: Record<string, string> = {}
  if (!skipComponents) {
    const requested = [...new Set([...template.components, ...extraComponents])]
    if (includeAgentRules && !requested.includes("agent-rules")) {
      requested.push("agent-rules")
    }
    const sp = ui.spinner(`Installing ${requested.length} component(s) from ${config.registryUrl}…`)
    sp.start(`Installing ${requested.join(", ")}…`)
    try {
      const client = createRegistryClient({ url: config.registryUrl })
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
      sp.stop(
        `Installed ${componentsInstalled.length} component(s): ${ui.err.dim(componentsInstalled.join(", "))}`,
      )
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
    if (gitInitialized && mode.format === "human" && !mode.quiet) {
      ui.step("Initialized git repository")
    }
  }

  // Run bun install
  let installRan = false
  if (!skipInstall) {
    const sp = ui.spinner("Installing dependencies with bun install…")
    sp.start("Installing dependencies with bun install…")
    installRan = await runBunInstall(cwd, mode.interactive && mode.colorStderr)
    if (installRan) {
      sp.stop("Dependencies installed")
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
  nextLines.push(
    `${ui.err.cyan("bun run dev")}          ${ui.err.dim("# start dev server with hot reload + typecheck")}`,
  )
  nextLines.push(
    `${ui.err.cyan("bunx hyper add")}       ${ui.err.dim("# interactive picker for 37 components")}`,
  )
  if (!includeAgentRules) {
    nextLines.push(
      `${ui.err.cyan("bunx hyper add agent-rules")}  ${ui.err.dim("# AI agent rules")}`,
    )
  }
  if (template.name === "ai" || template.name === "production") {
    nextLines.push("")
    nextLines.push(`${ui.err.dim("API docs:")}   ${ui.err.underline("http://localhost:3000/docs")}`)
  }
  nextLines.push(
    `${ui.err.dim("Docs & MCP:")} ${ui.err.underline("https://hyperjs.ai/docs")}  ${ui.err.dim(ui.err.sym.dot)}  ${ui.err.dim(`${config.registryUrl}/mcp`)}`,
  )

  ui.note(nextLines, "Next steps")
  ui.outro(`Ready to build ${ui.err.bold(appName)}.`)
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
  pkg.dependencies = { ...peerDeps, ...(pkg.dependencies ?? {}) }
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
