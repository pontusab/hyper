#!/usr/bin/env bun
/** Executable entry point for the `hyper` CLI. */
import { resolve } from "node:path"
import { boolFlag, parseArgs, stringFlag } from "./args.ts"
import { runAdd } from "./commands/add.ts"
import { runBench } from "./commands/bench.ts"
import { runBuild } from "./commands/build.ts"
import { runClient } from "./commands/client.ts"
import { runCompress } from "./commands/compress.ts"
import { runDev } from "./commands/dev.ts"
import { runDiff } from "./commands/diff.ts"
import { runDoctor } from "./commands/doctor.ts"
import { runEnvCheck } from "./commands/env.ts"
import { COMMAND_HELP, runHelp } from "./commands/help.ts"
import { runInit } from "./commands/init.ts"
import { runList } from "./commands/list.ts"
import { runMcp } from "./commands/mcp.ts"
import { runOpenapi } from "./commands/openapi.ts"
import { runOptimize } from "./commands/optimize.ts"
import { runRemove } from "./commands/remove.ts"
import { runRoutes } from "./commands/routes.ts"
import { runSecurity } from "./commands/security.ts"
import { runTest } from "./commands/test.ts"
import { runTypecheck } from "./commands/typecheck.ts"
import { runUpdate } from "./commands/update.ts"
import { runVersion } from "./commands/version.ts"
import { createUI, resolveMode, suggest } from "./ui/index.ts"

const ALL_COMMANDS = [...Object.keys(COMMAND_HELP), "create", "rm", "search", "ls", "help"]

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2))
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)

  // Global `--cwd` / `-C` directory switch.
  const cwdFlag = stringFlag(args.flags, "cwd", "C", "c")
  if (cwdFlag) {
    try {
      process.chdir(resolve(process.cwd(), cwdFlag))
    } catch {
      ui.error(`Directory not found: "${cwdFlag}"`)
      return 2
    }
  }

  // `hyper --version` / `hyper -v` when no subcommand is given.
  if (!args.command && boolFlag(args.flags, "version", "v")) {
    return runVersion(args)
  }

  // Per-command help (`hyper <cmd> --help`) or top-level help (`hyper`, `hyper --help`).
  if (boolFlag(args.flags, "help", "h")) {
    return runHelp(args, args.command && args.command !== "help" ? args.command : undefined)
  }
  if (!args.command) {
    return runHelp(args)
  }

  switch (args.command) {
    case "init":
    case "create":
      return runInit(args)
    case "dev":
      return runDev(args)
    case "build":
      return runBuild(args)
    case "test":
      return runTest(args)
    case "typecheck":
      return runTypecheck(args)
    case "env":
      return runEnvCheck(args)
    case "routes":
      return runRoutes(args)
    case "compress":
      return runCompress(args)
    case "client":
      return runClient(args)
    case "mcp":
      return runMcp(args)
    case "openapi":
      return runOpenapi(args)
    case "add":
      return runAdd(args)
    case "remove":
    case "rm":
      return runRemove(args)
    case "diff":
      return runDiff(args)
    case "update":
      return runUpdate(args)
    case "list":
    case "search":
    case "ls":
      return runList(args)
    case "doctor":
      return runDoctor(args)
    case "bench":
      return runBench(args)
    case "optimize":
      return runOptimize(args)
    case "security":
      return runSecurity(args)
    case "version":
      return runVersion(args)
    case "help":
      return runHelp(args)
    default: {
      const suggestions = suggest(args.command, ALL_COMMANDS)
      if (mode.format === "json") {
        console.log(JSON.stringify({ error: `unknown command: ${args.command}`, suggestions }))
      } else {
        ui.error(`Unknown command: "${args.command}"`, {
          ...(suggestions.length > 0 && { suggestions }),
          hint: `Run ${ui.err.cmd("hyper --help")} to see all commands.`,
        })
      }
      return 2
    }
  }
}

main()
  .then((code) => {
    process.exit(code)
  })
  .catch((err: unknown) => {
    // Always restore cursor if anything threw unexpectedly during a prompt/spinner.
    if (process.stderr.isTTY) process.stderr.write("\x1b[?25h")
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`error: ${msg}`)
    if (
      (process.env.DEBUG || process.argv.includes("--verbose")) &&
      err instanceof Error &&
      err.stack
    ) {
      console.error(err.stack)
    }
    process.exit(1)
  })
