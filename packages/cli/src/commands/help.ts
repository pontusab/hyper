/**
 * Top-level and per-command help following clig.dev principles:
 *   - Scannable groups, examples upfront, web docs link
 *   - `hyper <command> --help` and `hyper help <command>` show rich command help
 */

import type { ParsedArgs } from "../args.ts"
import { renderBanner } from "../banner.ts"
import { createUI, resolveMode, suggest } from "../ui/index.ts"
import { readCliVersion } from "./version.ts"

interface CommandHelp {
  readonly usage: string
  readonly summary: string
  readonly options: ReadonlyArray<readonly [string, string]>
  readonly examples: readonly string[]
  readonly docs?: string
}

export const COMMAND_HELP: Readonly<Record<string, CommandHelp>> = {
  init: {
    usage: "hyper init [template] [options]",
    summary:
      "Scaffold a new Hyper app (interactive wizard in a TTY, or flag-driven in CI/agents). Templates: minimal, api, ai, production.",
    options: [
      ["-t, --template <name>", "Template: minimal, api, ai, production"],
      ["-d, --dir <path>", "Target directory (default: current directory or prompt)"],
      ["--add <a,b,...>", "Extra registry components to install immediately"],
      ["--alias <alias>", "Import alias written to tsconfig.json (default: @hyper)"],
      ["--base-dir <dir>", "Vendored source directory (default: src/hyper)"],
      ["--agent-rules", "Install AGENTS.md + .grok/rules/hyper.md"],
      ["--git / --no-git", "Initialize a git repository"],
      ["--no-components", "Skip installing registry components"],
      ["--no-install", "Skip running bun install"],
      ["-y, --yes", "Accept defaults without prompting"],
      ["-f, --force", "Overwrite existing files in target directory"],
      ["--json", "Emit JSON summary"],
    ],
    examples: [
      "hyper init",
      "hyper init api --dir my-api",
      "hyper init production --dir billing-api --agent-rules -y",
      "hyper init minimal --dir demo --add cors,openapi,auth-jwt",
    ],
    docs: "https://hyperjs.ai/docs/quick-start",
  },
  add: {
    usage: "hyper add [component...] [options]",
    summary:
      "Copy component source into your repo, resolve transitive registry deps, and rewrite imports. Opens an interactive searchable picker when called with no arguments in a TTY.",
    options: [
      ["-a, --all", "Install every component in the registry"],
      ["--info", "Print component metadata, files, and README without installing"],
      ["--view", "Print rewritten file contents without writing (dry-run)"],
      ["--diff", "Preview unified diff against local files without writing"],
      ["-n, --dry-run", "Preview changes without modifying disk"],
      ["-f, --force, -o, --overwrite", "Overwrite locally modified files"],
      ["--install", "Automatically run `bun add` for required peer deps"],
      ["--offline", "Use bundled offline snapshot instead of network"],
      ["--json", "Emit JSON outcome"],
    ],
    examples: [
      "hyper add",
      "hyper add cors rate-limit",
      "hyper add openapi --info",
      "hyper add auth-jwt --diff",
      "hyper add testing --install",
    ],
    docs: "https://hyperjs.ai/docs/registry",
  },
  remove: {
    usage: "hyper remove [component...] [options]",
    summary:
      "Remove installed registry components from your repo and update hyper.lock.json. Alias: `hyper rm`.",
    options: [
      ["-n, --dry-run", "Preview files that would be removed"],
      ["-f, --force", "Remove even if files were edited or another component needs it"],
      ["-y, --yes", "Skip confirmation prompt"],
      ["--json", "Emit JSON outcome"],
    ],
    examples: ["hyper remove", "hyper remove cors", "hyper rm rate-limit --yes"],
  },
  list: {
    usage: "hyper list [query] [options]",
    summary:
      "Browse or search the Hyper component registry, grouped by category with installed indicators. Aliases: `search`, `ls`.",
    options: [
      ["--installed", "Only show components installed in this project"],
      ["--category <name>", "Filter by category (e.g. auth, api, observability)"],
      ["--offline", "Read from the bundled offline snapshot"],
      ["-q, --quiet", "Print component names only (one per line)"],
      ["--json", "Emit JSON array"],
    ],
    examples: [
      "hyper list",
      "hyper search auth",
      "hyper list --installed",
      "hyper list --category api",
    ],
  },
  diff: {
    usage: "hyper diff [component...] [options]",
    summary:
      "Show unified diffs between your local component files and the registry. Diffs all installed components when called with no arguments.",
    options: [
      ["--stat", "Show file statuses and +/- counts without hunk lines"],
      ["--full", "Show all diff lines without truncation"],
      ["--offline", "Diff against the bundled offline snapshot"],
      ["--json", "Emit JSON diff report"],
    ],
    examples: ["hyper diff", "hyper diff core", "hyper diff cors --stat"],
  },
  update: {
    usage: "hyper update [component...] [options]",
    summary:
      "Update installed components to the latest registry versions while preserving local drift protection.",
    options: [
      ["--check", "Check for outdated components without writing (exits 1 if outdated)"],
      ["-n, --dry-run", "Preview updates without writing"],
      ["-f, --force", "Overwrite locally modified files"],
      ["-y, --yes", "Apply updates without confirmation prompt"],
      ["--json", "Emit JSON summary"],
    ],
    examples: ["hyper update", "hyper update --check", "hyper update core --yes"],
  },
  doctor: {
    usage: "hyper doctor [options]",
    summary:
      "Diagnose Bun version, hyper.config.json, tsconfig.json alias & DOM libs, @types/bun, entry discovery, local drift, missing peer deps, and registry reachability.",
    options: [
      ["--fix", "Automatically repair fixable issues (tsconfig paths & DOM libs)"],
      ["--offline", "Skip remote registry reachability check"],
      ["--json", "Emit JSON report"],
    ],
    examples: ["hyper doctor", "hyper doctor --fix", "hyper doctor --json"],
  },
  dev: {
    usage: "hyper dev [entry] [options]",
    summary: "Run your app with Bun 1.5 native hot reload and built-in TypeScript checking.",
    options: [
      ["--test", "Also run `bun test --watch` alongside the dev server"],
      ["--no-types", "Skip `--check` typechecking on reload"],
    ],
    examples: ["hyper dev", "hyper dev src/app.ts --test"],
  },
  build: {
    usage: "hyper build [entry] [options]",
    summary: "Compile a trimmed native AOT binary via `bun compile`, or emit a JS bundle.",
    options: [
      ["--outDir <dir>", "Output directory (default: dist)"],
      ["--outfile <path>", "Explicit output binary path"],
      ["--bundle", "Emit a JS bundle via Bun.build instead of a native binary"],
      ["--minify", "Minify the JS bundle (implies --bundle)"],
      ["--dts", "Emit .d.ts declarations (implies --bundle)"],
      ["--no-trim", "Keep the full Bun runtime in the compiled binary"],
      ["--smol", "Bake in a smaller GC heap: less RSS, slower for allocation-heavy apps"],
      ["--no-compile-runtime", "Emit compact AOT artifact without embedding Bun runtime"],
      ["--strict", "Disallow runtime code generation from strings"],
      ["--explain[=<mode>]", "Print Bun AOT diagnostics (text, json, allocations, guards, trim)"],
      ["--aot-order <file>", "Profile-guided AOT layout order file"],
      ["--aot-record-order", "Build instrumented binary that records layout order"],
      ["--json", "Emit JSON build summary"],
    ],
    examples: ["hyper build", "hyper build src/app.ts --strict", "hyper build --bundle --minify"],
  },
  routes: {
    usage: "hyper routes [entry] [options]",
    summary: "Inspect the compiled route graph with colorized methods, path params, and badges.",
    options: [
      ["-m, --method <METHOD>", "Filter by HTTP method (GET, POST, etc.)"],
      ["--filter <query>", "Filter by path, name, or tag substring"],
      ["--mcp", "Only show routes annotated for MCP"],
      ["-q, --quiet", "Print `METHOD /path` lines only"],
      ["--json", "Emit JSON route list"],
    ],
    examples: ["hyper routes", "hyper routes --method POST", "hyper routes --mcp --json"],
  },
  security: {
    usage: "hyper security [entry] [options]",
    summary:
      "Audit your app's secure-by-default posture (headers, body limit, proto guard, CSRF, auth rate limits, timeouts).",
    options: [
      ["--check", "Run security audit (default)"],
      ["--json", "Emit JSON audit report for CI"],
    ],
    examples: ["hyper security", "hyper security --check src/app.ts --json"],
  },
  test: {
    usage: "hyper test [entry] [options]",
    summary:
      "Run .example() route contracts, bun:test, plus optional typecheck and attack-corpus fuzzing.",
    options: [
      ["--aot", "Run bun:test under AOT mode"],
      ["--fuzz", "Run per-route attack corpus (requires @hyper/testing)"],
      ["--types", "Also run `bun check`"],
      ["--reporter=junit", "Write JUnit XML report (default: ./test-report.xml)"],
      ["--junit <path>", "Custom JUnit XML output path"],
      ["--json", "Emit JSON results"],
    ],
    examples: ["hyper test", "hyper test --types --fuzz", "hyper test --reporter=junit"],
  },
  typecheck: {
    usage: "hyper typecheck [files...] [options]",
    summary: "Run Bun's built-in TypeScript checker against your project.",
    options: [
      ["-p <tsconfig>", "Path to tsconfig.json (default: tsconfig.json)"],
      ["--aot", "Enable AOT typecheck mode"],
      ["--explain[=<mode>]", "Print checker diagnostics"],
    ],
    examples: ["hyper typecheck", "hyper typecheck --aot"],
  },
  openapi: {
    usage: "hyper openapi [out] [options]",
    summary: "Emit an OpenAPI 3.1 / 3.2 specification JSON document to stdout or a file.",
    options: [
      ["--title <name>", "Override OpenAPI info.title"],
      ["--version <ver>", "Override OpenAPI info.version"],
      ["--openapi-version <v>", "Spec version: 3.1.0, 3.1.1, or 3.2.0"],
      ["--json", "Compact JSON output when writing to stdout"],
    ],
    examples: ["hyper openapi", "hyper openapi ./openapi.json --openapi-version=3.2.0"],
  },
  client: {
    usage: "hyper client <outDir> [entry] [options]",
    summary: "Generate a typed RPC client (client.js + client.d.ts) from your app's routes.",
    options: [
      ["--baseUrl <url>", "Default base URL baked into the client"],
      ["--name <ident>", "Root export name (default: api)"],
      ["--result-types", "Emit Result<T, E> tagged union return types"],
      ["--json", "Emit JSON summary"],
    ],
    examples: ["hyper client ./sdk", "hyper client ./sdk src/app.ts --result-types"],
  },
  mcp: {
    usage: "hyper mcp [entry] [options]",
    summary: "Serve your app over Model Context Protocol (MCP) or audit its exposed tool surface.",
    options: [
      ["--audit", "Print the exposed MCP tool surface without serving"],
      ["--manifest", "Write the raw MCP manifest JSON to stdout"],
      ["--port <port>", "Server port (default: 5174)"],
      ["--json", "Emit JSON audit report"],
    ],
    examples: ["hyper mcp --audit", "hyper mcp --port 5174"],
  },
  env: {
    usage: "hyper env [entry] [options]",
    summary: "Validate environment variables against your app's declared schema.",
    options: [
      ["--check", "Validate env and print redacted values (default)"],
      ["--unsafe-print", "Print resolved values without secret redaction"],
      ["--json", "Emit JSON output"],
    ],
    examples: ["hyper env --check", "hyper env --check --json"],
  },
  bench: {
    usage: "hyper bench [entry] [options]",
    summary: "Run a reproducible in-process latency and throughput benchmark against your app.",
    options: [
      ["--path <path>", "Route path to benchmark (default: first route or /)"],
      ["-m, --method <M>", "HTTP method (default: GET)"],
      ["-n <count>", "Measured iterations (default: 20000)"],
      ["--warmup <count>", "Warmup iterations (default: 2000)"],
      ["--p50 <us>", "Target p50 latency in microseconds (default: 250)"],
      ["--p95 <us>", "Target p95 latency in microseconds (default: 800)"],
      ["--tests", "Benchmark every static route in the app"],
      ["--json", "Emit JSON report for CI perf gates"],
    ],
    examples: ["hyper bench --path /health", "hyper bench --tests --json"],
  },
  compress: {
    usage: "hyper compress <dir> [--json]",
    summary:
      "Write .zst, .br, and .gz files next to static assets, for `staticFiles({ precompressed: true })`. Files that are up to date are skipped.",
    options: [["--json", "Emit JSON summary"]],
    examples: ["hyper compress public"],
    docs: "https://hyperjs.ai/docs/packages/static",
  },
  version: {
    usage: "hyper version [--json]",
    summary: "Print Hyper CLI version, Bun version, and host platform.",
    options: [["--json", "Emit JSON version info"]],
    examples: ["hyper version", "hyper -v"],
  },
}

const ALIAS_TO_CANONICAL: Readonly<Record<string, string>> = {
  create: "init",
  rm: "remove",
  search: "list",
  ls: "list",
}

export const HELP_TEXT = `hyper — API framework for Bun, distributed as source

Usage:
  hyper <command> [options]

Getting Started:
  init [template]       Scaffold a new app (interactive wizard, or minimal/api/ai/production)
  doctor [--fix]        Diagnose toolchain, tsconfig, peer deps, drift & registry health

Registry:
  add [component...]    Copy components into your repo (interactive picker if no args)
  remove [component...] Remove installed components and update hyper.lock.json (alias: rm)
  list [query]          Browse / search the registry catalog (aliases: search, ls)
  diff [component...]   Show unified diffs between local files and the registry
  update [component...] Update installed components to latest registry versions

Development & Build:
  dev [entry]           Run app with Bun hot reload + built-in typecheck (--test)
  build [entry]         Compile a trimmed native AOT binary (--bundle, --strict, --explain)
  test [entry]          Run .example() contracts + bun:test (--types, --fuzz, --aot)
  typecheck             Run bun check against the project

Inspect & Generate:
  routes [entry]        Print the route graph (--method, --filter, --mcp)
  security [entry]      Audit secure-by-default posture
  openapi [out]         Emit OpenAPI 3.1 / 3.2 spec
  client <out> [entry]  Generate a typed RPC client
  mcp [entry]           Serve or audit MCP tool surface (--audit, --manifest)
  env [entry]           Validate environment against declared schema
  bench [entry]         Run in-process latency & throughput benchmark
  compress <dir>        Precompress static assets
  version               Print Hyper + Bun versions

Global Options:
  -C, --cwd <dir>       Run as if started in <dir>
  -y, --yes             Accept defaults without prompting
  -q, --quiet           Minimal output
  --json                Machine-readable JSON output
  --no-color            Disable ANSI colors (also respects NO_COLOR)
  -h, --help            Show help (works on any subcommand: hyper add --help)

Examples:
  hyper init
  hyper add             # interactive searchable component picker
  hyper add cors auth-jwt
  hyper doctor --fix

Docs: https://hyperjs.ai/docs`

export async function runHelp(args?: ParsedArgs, targetCommand?: string): Promise<number> {
  const mode = resolveMode(args?.flags ?? {})
  const ui = createUI(mode)
  const s = ui.out

  const rawTarget = targetCommand ?? args?.positional[0]
  if (rawTarget) {
    const canonical = ALIAS_TO_CANONICAL[rawTarget] ?? rawTarget
    const info = COMMAND_HELP[canonical]
    if (!info) {
      ui.error(`No help entry for "${rawTarget}"`, {
        suggestions: suggest(rawTarget, Object.keys(COMMAND_HELP)),
        hint: `Run ${ui.err.cmd("hyper --help")} to see all commands.`,
      })
      return 2
    }

    console.log(`${s.bold(s.cyan(`hyper ${canonical}`))}  ${s.dim(s.sym.dot)}  ${info.summary}\n`)
    console.log(`${s.bold("Usage:")}\n  ${s.cyan(info.usage)}\n`)
    if (info.options.length > 0) {
      console.log(s.bold("Options:"))
      const optW = Math.max(...info.options.map(([o]) => o.length))
      for (const [opt, desc] of info.options) {
        console.log(`  ${s.cyan(opt.padEnd(optW))}  ${desc}`)
      }
      console.log()
    }
    if (info.examples.length > 0) {
      console.log(s.bold("Examples:"))
      for (const ex of info.examples) console.log(`  ${s.dim("$")} ${s.cyan(ex)}`)
      console.log()
    }
    if (info.docs) {
      console.log(`${s.dim("Docs:")} ${s.underline(info.docs)}`)
    }
    return 0
  }

  if (!s.enabled) {
    console.log(HELP_TEXT)
    return 0
  }

  // Stylized top-level help for color TTYs — opens with the signature Hyper banner.
  if (!process.env.CI && !process.env.HYPER_NO_BANNER) {
    const version = await readCliVersion()
    process.stdout.write(renderBanner(version, { color: s.enabled, unicode: s.unicode }))
  } else {
    console.log(
      `${s.bold(s.cyan("hyper"))}  ${s.gray(s.sym.dot)}  API framework for Bun, distributed as source\n`,
    )
  }

  const section = (title: string, items: ReadonlyArray<readonly [string, string]>): void => {
    console.log(s.bold(title))
    for (const [cmd, desc] of items) {
      console.log(`  ${s.cyan(cmd.padEnd(22))} ${desc}`)
    }
    console.log()
  }

  console.log(`${s.bold("Usage:")}\n  ${s.cyan("hyper <command> [options]")}\n`)

  section("Getting Started", [
    ["init [template]", "Scaffold a new app (interactive wizard, or minimal/api/ai/production)"],
    ["doctor [--fix]", "Diagnose toolchain, tsconfig, peer deps, drift & registry health"],
  ])
  section("Registry", [
    ["add [component...]", "Copy components into your repo (interactive picker if no args)"],
    ["remove [component...]", "Remove installed components & update lockfile (alias: rm)"],
    ["list [query]", "Browse / search the registry catalog (aliases: search, ls)"],
    ["diff [component...]", "Show unified diffs between local files and the registry"],
    ["update [component...]", "Update installed components to latest registry versions"],
  ])
  section("Development & Build", [
    ["dev [entry]", "Run app with Bun hot reload + built-in typecheck (--test)"],
    ["build [entry]", "Compile a trimmed native AOT binary (--bundle, --strict, --explain)"],
    ["test [entry]", "Run .example() contracts + bun:test (--types, --fuzz, --aot)"],
    ["typecheck", "Run bun check against the project"],
  ])
  section("Inspect & Generate", [
    ["routes [entry]", "Print the route graph (--method, --filter, --mcp)"],
    ["security [entry]", "Audit secure-by-default posture"],
    ["openapi [out]", "Emit OpenAPI 3.1 / 3.2 spec"],
    ["client <out> [entry]", "Generate a typed RPC client"],
    ["mcp [entry]", "Serve or audit MCP tool surface (--audit, --manifest)"],
    ["env [entry]", "Validate environment against declared schema"],
    ["bench [entry]", "Run in-process latency & throughput benchmark"],
    ["compress <dir>", "Precompress static assets"],
    ["version", "Print Hyper + Bun versions"],
  ])
  section("Global Options", [
    ["-C, --cwd <dir>", "Run as if started in <dir>"],
    ["-y, --yes", "Accept defaults without prompting"],
    ["-q, --quiet", "Minimal output"],
    ["--json", "Machine-readable JSON output"],
    ["--no-color", "Disable ANSI colors (also respects NO_COLOR)"],
    ["-h, --help", "Show help (works per command: hyper add --help)"],
  ])

  console.log(s.bold("Examples:"))
  console.log(
    `  ${s.dim("$")} ${s.cyan("hyper init")}                  ${s.dim("# interactive setup wizard")}`,
  )
  console.log(
    `  ${s.dim("$")} ${s.cyan("hyper add")}                   ${s.dim("# searchable component picker")}`,
  )
  console.log(
    `  ${s.dim("$")} ${s.cyan("hyper add cors auth-jwt")}     ${s.dim("# install components directly")}`,
  )
  console.log(
    `  ${s.dim("$")} ${s.cyan("hyper doctor --fix")}          ${s.dim("# check & repair project setup")}`,
  )
  console.log(`\n${s.dim("Docs:")} ${s.underline("https://hyperjs.ai/docs")}`)
  return 0
}
