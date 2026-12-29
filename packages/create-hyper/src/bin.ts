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
import { mkdir, readdir, stat } from "node:fs/promises"
import { resolve } from "node:path"
import { VERSION } from "./index.ts"

interface Argv {
  readonly name: string | undefined
  readonly template: string | undefined
  readonly force: boolean
  readonly help: boolean
  readonly extraArgs: readonly string[]
  readonly error: string | undefined
}

const VALUE_FLAGS: Readonly<Record<string, true>> = {
  "--template": true,
  "-t": true,
  "--runtime": true,
  "-r": true,
  "--add": true,
  "--components": true,
  "--alias": true,
  "--base-dir": true,
  "--baseDir": true,
  "--dir": true,
  "-d": true,
}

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
      const val = argv[i + 1]
      if (val === undefined || val === "" || val.startsWith("-")) {
        return {
          name: positional[0],
          template: undefined,
          force,
          help,
          extraArgs,
          error: `missing value for ${a}`,
        }
      }
      template = val
      i++
      continue
    }
    if (a.startsWith("--template=")) {
      const val = a.slice("--template=".length)
      if (val === "" || val.startsWith("-")) {
        return {
          name: positional[0],
          template: undefined,
          force,
          help,
          extraArgs,
          error: `invalid value for --template: ${val || "(empty)"}`,
        }
      }
      template = val
      continue
    }
    if (a.startsWith("-")) {
      extraArgs.push(a)
      if (!a.includes("=") && Object.hasOwn(VALUE_FLAGS, a)) {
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
  return { name: positional[0], template, force, help, extraArgs, error: undefined }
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
  -r, --runtime <name>    Target runtime (bun, cloudflare, node; default: bun)
  -t, --template <name>   Template to use (minimal, api, ai, production, react)
  --add <a,b,...>         Extra registry components to install
  --agent-rules           Include AI agent rules (AGENTS.md)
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
  bun create hyper my-worker --runtime cloudflare
  bun create hyper my-node-api --runtime node
  bun create hyper my-api --template production --agent-rules -y`)
}

function errorCode(err: unknown): string | undefined {
  return err !== null && typeof err === "object" && "code" in err
    ? String((err as { code?: unknown }).code)
    : undefined
}

async function prepareDir(dir: string, force: boolean): Promise<string | undefined> {
  try {
    const info = await stat(dir)
    if (!info.isDirectory()) {
      return `${dir} exists and is not a directory.`
    }
    const existing = await readdir(dir)
    if (existing.length > 0 && !force) {
      return `${dir} is not empty. Pass --force to overwrite.`
    }
    return undefined
  } catch (err) {
    if (errorCode(err) !== "ENOENT") {
      return `cannot access ${dir}: ${err instanceof Error ? err.message : String(err)}`
    }
    await mkdir(dir, { recursive: true })
    return undefined
  }
}

async function main(): Promise<number> {
  const args = parse(process.argv.slice(2))
  if (args.help) {
    printHelp()
    return 0
  }
  if (args.error !== undefined) {
    console.error(`error: ${args.error}`)
    return 1
  }

  const cliArgs = [`@usehyper/cli@${VERSION}`, "init"]
  if (args.template) {
    cliArgs.push(args.template)
  }

  if (args.name) {
    const dir = resolve(process.cwd(), args.name)
    const dirError = await prepareDir(dir, args.force)
    if (dirError !== undefined) {
      console.error(`error: ${dirError}`)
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

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
