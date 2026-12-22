/**
 * Zero-dependency CLI argument parser.
 *
 * Supports:
 *   hyper <command> [positional...] [--flag value] [--flag=value] [--bool] [-s] [-- ...]
 *
 * Known boolean flags never greedily consume a following positional argument,
 * so both `hyper add cors --force` and `hyper add --force cors` work cleanly.
 */

export interface ParsedArgs {
  readonly command: string | undefined
  readonly positional: readonly string[]
  readonly flags: Readonly<Record<string, string | boolean>>
}

const BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "json",
  "yes",
  "defaults",
  "quiet",
  "silent",
  "verbose",
  "no-color",
  "no-interactive",
  "non-interactive",
  "no-input",
  "force",
  "overwrite",
  "dry-run",
  "info",
  "list",
  "all",
  "view",
  "diff",
  "full",
  "stat",
  "installed",
  "check",
  "fix",
  "install",
  "no-install",
  "no-components",
  "agent-rules",
  "with-agent-rules",
  "no-agent-rules",
  "git",
  "no-git",
  "bundle",
  "minify",
  "dts",
  "aot",
  "trim",
  "no-trim",
  "smol",
  "no-compile-runtime",
  "strict",
  "aot-record-order",
  "test",
  "tests",
  "types",
  "no-types",
  "fuzz",
  "audit",
  "manifest",
  "mcp",
  "unsafe-print",
  "unsafePrint",
  "result-types",
  "resultTypes",
  "offline",
])

/** Short flags that take a value argument (e.g. `-t api`, `-d my-app`, `-C dir`). */
const VALUE_SHORT_FLAGS = new Set(["t", "d", "o", "p", "c", "C", "m", "n"])

/** Short-to-long flag aliases normalized alongside the short key. */
const SHORT_ALIASES: Readonly<Record<string, string>> = {
  h: "help",
  v: "version",
  y: "yes",
  f: "force",
  o: "overwrite",
  q: "quiet",
  s: "silent",
  a: "all",
  t: "template",
  d: "dir",
  C: "cwd",
  c: "cwd",
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  let command: string | undefined
  const rest: string[] = []

  // Allow global flags before the command (e.g. `hyper --cwd foo routes`, `hyper -v`).
  let i = 0
  while (i < argv.length) {
    const a = argv[i]!
    if (command === undefined) {
      if (a === "--cwd" || a === "-C" || a === "-c") {
        rest.push(a)
        if (i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) {
          rest.push(argv[i + 1]!)
          i += 2
          continue
        }
        i++
        continue
      }
      if (!a.startsWith("-")) {
        command = a
        i++
        continue
      }
    }
    rest.push(a)
    i++
  }

  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  let afterDoubleDash = false

  for (let j = 0; j < rest.length; j++) {
    const a = rest[j]!
    if (afterDoubleDash) {
      positional.push(a)
      continue
    }
    if (a === "--") {
      afterDoubleDash = true
      continue
    }
    if (a.startsWith("--")) {
      const body = a.slice(2)
      const eq = body.indexOf("=")
      if (eq !== -1) {
        const key = body.slice(0, eq)
        const rawVal = body.slice(eq + 1)
        flags[key] = rawVal === "true" ? true : rawVal === "false" ? false : rawVal
        continue
      }
      const key = body
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true
        continue
      }
      const next = rest[j + 1]
      if (next !== undefined && !next.startsWith("-")) {
        flags[key] = next
        j++
      } else {
        flags[key] = true
      }
    } else if (a.startsWith("-") && a.length > 1) {
      const short = a.slice(1)
      // `-n` is special: in `hyper bench -n 5000` it's numeric, in `hyper add -n cors` it's --dry-run.
      const next = rest[j + 1]
      if (short === "n") {
        if (next !== undefined && /^\d+$/.test(next)) {
          flags.n = next
          j++
        } else {
          flags.n = true
          flags["dry-run"] = true
        }
        continue
      }
      if (short.length === 1 && VALUE_SHORT_FLAGS.has(short) && short !== "o") {
        if (next !== undefined && !next.startsWith("-")) {
          flags[short] = next
          const long = SHORT_ALIASES[short]
          if (long) flags[long] = next
          j++
        } else {
          flags[short] = true
        }
        continue
      }
      // Support bundled short boolean flags like `-yf` or single `-y`.
      for (const ch of short) {
        flags[ch] = true
        const long = SHORT_ALIASES[ch]
        if (long) flags[long] = true
      }
    } else {
      positional.push(a)
    }
  }

  return { command, positional, flags }
}

export function isJson(flags: Readonly<Record<string, string | boolean>>): boolean {
  return flags.json === true || flags.json === "true"
}

export function stringFlag(
  flags: Readonly<Record<string, string | boolean>>,
  ...keys: string[]
): string | undefined {
  for (const k of keys) {
    const v = flags[k]
    if (typeof v === "string" && v.length > 0) return v
  }
  return undefined
}

export function boolFlag(
  flags: Readonly<Record<string, string | boolean>>,
  ...keys: string[]
): boolean {
  for (const k of keys) {
    const v = flags[k]
    if (v === true || v === "true") return true
  }
  return false
}
