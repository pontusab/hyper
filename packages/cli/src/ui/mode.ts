/**
 * Shared CLI mode resolution — inspired by Vercel's CLI Design Guidelines and clig.dev.
 *
 * Resolves four orthogonal settings once per invocation so individual commands
 * never scatter ad-hoc `process.stdout.isTTY` or `process.env.CI` checks:
 *
 *   - `format`:      "human" | "json"
 *   - `interactive`: whether TTY prompts and spinners are allowed
 *   - `color`:       whether ANSI styling is enabled on stdout / stderr
 *   - `quiet`:       minimal output (--quiet / -q / --silent / -s)
 *   - `consent`:     skip confirmations (--yes / -y)
 */

import type { ParsedArgs } from "../args.ts"

export interface CliMode {
  readonly format: "human" | "json"
  readonly interactive: boolean
  readonly colorStdout: boolean
  readonly colorStderr: boolean
  readonly quiet: boolean
  readonly consent: boolean
  readonly unicode: boolean
  readonly isAgent: boolean
  readonly isCI: boolean
}

const AGENT_ENV_VARS = [
  "CURSOR_AGENT",
  "CLAUDECODE",
  "CLAUDE_CODE",
  "CODEX",
  "CODEX_CI",
  "AIDER",
  "OPENCODE",
  "GROK_AGENT",
] as const

export function detectAgent(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const key of AGENT_ENV_VARS) {
    const v = env[key]
    if (v !== undefined && v !== "" && v !== "0" && v !== "false") return true
  }
  return false
}

export function detectCI(env: NodeJS.ProcessEnv = process.env): boolean {
  const ci = env.CI
  return (
    (ci !== undefined && ci !== "" && ci !== "0" && ci !== "false") ||
    Boolean(env.GITHUB_ACTIONS) ||
    Boolean(env.GITLAB_CI) ||
    Boolean(env.BUILDKITE) ||
    Boolean(env.CIRCLECI)
  )
}

function shouldUseColor(
  stream: NodeJS.WriteStream | undefined,
  flags: Readonly<Record<string, string | boolean>>,
  env: NodeJS.ProcessEnv,
): boolean {
  if (flags["no-color"] === true || flags.color === false || flags.color === "false") return false
  if (flags.json === true || flags.json === "true") return false
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false
  if (env.TERM === "dumb") return false
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "" && env.FORCE_COLOR !== "0") {
    return true
  }
  return Boolean(stream?.isTTY)
}

export function resolveMode(
  flags: ParsedArgs["flags"] = {},
  env: NodeJS.ProcessEnv = process.env,
): CliMode {
  const json = flags.json === true || flags.json === "true"
  const quiet =
    flags.quiet === true ||
    flags.q === true ||
    flags.silent === true ||
    flags.s === true
  const consent = flags.yes === true || flags.y === true || flags.defaults === true
  const isCI = detectCI(env)
  const isAgent = detectAgent(env)

  const explicitNonInteractive =
    flags["no-interactive"] === true ||
    flags["non-interactive"] === true ||
    flags["no-input"] === true ||
    flags.interactive === false ||
    flags.interactive === "false"

  const forceInteractive =
    flags["non-interactive"] === "false" || flags.interactive === true || flags.interactive === "true"

  const hasTty = Boolean(process.stdin?.isTTY && process.stderr?.isTTY)
  const interactive =
    !json &&
    !quiet &&
    !consent &&
    !explicitNonInteractive &&
    !isCI &&
    hasTty &&
    (!isAgent || forceInteractive)

  const colorStdout = shouldUseColor(process.stdout, flags, env)
  const colorStderr = shouldUseColor(process.stderr, flags, env)
  const unicode = env.TERM !== "dumb" && (process.platform !== "win32" || Boolean(env.WT_SESSION))

  return {
    format: json ? "json" : "human",
    interactive,
    colorStdout,
    colorStderr,
    quiet,
    consent,
    unicode,
    isAgent,
    isCI,
  }
}
