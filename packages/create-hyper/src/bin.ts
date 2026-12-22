#!/usr/bin/env bun
/**
 * `bun create hyper [name]` — thin shim that delegates to `@usehyper/cli`'s
 * `init` command. The CLI is the source of truth for templates, interactive
 * prompts, registry resolution, and tsconfig patching.
 *
 *   bun create hyper                                # interactive wizard
 *   bun create hyper my-app                         # scaffold into ./my-app
 *   bun create hyper my-app --template api          # pick a template
 *   bun create hyper my-app --template production -y
 *   bun create hyper my-app --add cors,openapi --agent-rules
 */

import { spawn } from "node:child_process"
import { mkdir, readdir } from "node:fs/promises"
import { resolve } from "node:path"

interface Argv {
  readonly name: string | undefined
  readonly template: string | undefined
  readonly force: boolean
  readonly help: boolean
  readonly extraArgs: readonly string[]
}

const VALUE_FLAGS = new Set([
  "--template",
  "-t",
  "--add",
  "--components",
  "--alias",
  "--base-dir",
  "--baseDir",
  "--dir",
  "-d",
])

function parse(argv: readonly string[]): Argv {
  const positional: string[] = []
  const extraArgs: string[] = []
  let template: string | undefined
  let force = false
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--help" || a === "-h") {
      help = true
      continue
    }
    if (a === "--force" || a === "-f") {
      force = true
      extraArgs.push("--force")
      continue
    }
    if (a === "--template" || a === "-t") {
      template = argv[++i] ?? template
      continue
    }
    if (a.startsWith("--template=")) {
      template = a.slice("--template=".length)
      continue
    }
    if (a.startsWith("-")) {
      extraArgs.push(a)
      if (!a.includes("=") && VALUE_FLAGS.has(a)) {
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith("-")) {
          extraArgs.push(next)
          i++
        }
      }
      continue
    }
    positional.push(a)
  }
  return { name: positional[0], template, force, help, extraArgs }
}

function printHelp(): void {
  console.log(`create-hyper — scaffold a new Hyper app

Usage:
  bun create hyper [name] [options]

Templates:
  minimal      Core runtime only (/health + /hello/:name)
  api          Core + structured JSON logging
  ai           OpenAPI 3.1 + Scalar /docs + MCP tool annotations
  production   Logging, strict CORS, rate limit, /healthz probes, Scalar /docs

Options:
  -t, --template <name>   Template to use (minimal, api, ai, production)
  --add <a,b,...>         Extra registry components to install
  --agent-rules           Include AI agent rules (AGENTS.md + .grok/rules/hyper.md)
  --git / --no-git        Initialize a git repository
  --alias <alias>         Import alias (default: @hyper)
  --base-dir <dir>        Component source directory (default: src/hyper)
  --no-install            Skip bun install
  -y, --yes               Accept defaults without prompting
  -f, --force             Allow scaffolding into a non-empty directory
  --json                  Machine-readable JSON output
  -h, --help              Show this help

Examples:
  bun create hyper
  bun create hyper my-api --template api
  bun create hyper my-api --template production --agent-rules -y`)
}

async function main(): Promise<number> {
  const args = parse(process.argv.slice(2))
  if (args.help) {
    printHelp()
    return 0
  }

  const cliArgs = ["@usehyper/cli", "init"]
  if (args.template) {
    cliArgs.push(args.template)
  }

  if (args.name) {
    const dir = resolve(process.cwd(), args.name)
    await mkdir(dir, { recursive: true })
    const existing = await readdir(dir).catch(() => [])
    if (existing.length > 0 && !args.force) {
      console.error(`error: ${dir} is not empty. Pass --force to overwrite.`)
      return 1
    }
    cliArgs.push("--dir", dir)
  } else if (!process.stdin.isTTY) {
    printHelp()
    return 2
  }

  cliArgs.push(...args.extraArgs)

  return await new Promise<number>((res) => {
    const child = spawn("bunx", cliArgs, { stdio: "inherit" })
    child.on("exit", (code) => res(code ?? 1))
    child.on("error", (err) => {
      console.error(`error: failed to run @usehyper/cli init — ${err.message}`)
      res(1)
    })
  })
}

main().then((code) => process.exit(code))
