#!/usr/bin/env bun
/**
 * Fast deterministic static invariant scanner for the Hyper monorepo.
 *
 * Usage:
 *   bun .agents/skills/hyper-security-audit/scripts/audit-scan.ts
 *   bun .agents/skills/hyper-security-audit/scripts/audit-scan.ts packages/core/src
 *   bun .agents/skills/hyper-security-audit/scripts/audit-scan.ts --diff origin/main
 */

import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"

interface Finding {
  readonly severity: "error" | "warn"
  readonly rule: string
  readonly file: string
  readonly line: number
  readonly message: string
  readonly snippet: string
}

interface ScanRule {
  readonly id: string
  readonly severity: "error" | "warn"
  readonly pattern: RegExp
  readonly message: string
  readonly onlyIn?: RegExp
  readonly ignoreIn?: RegExp
  readonly allowLine?: RegExp
}

const RULES: readonly ScanRule[] = [
  {
    id: "no-as-any",
    severity: "error",
    pattern: /\bas\s+any\b/,
    message: "Avoid `as any` casts; use typed interfaces or narrow type guards.",
  },
  {
    id: "no-ts-ignore",
    severity: "error",
    pattern: /@ts-(?:ignore|nocheck)\b/,
    message: "Avoid `@ts-ignore` / `@ts-nocheck`; fix the underlying type.",
  },
  {
    id: "core-no-node-crypto",
    severity: "error",
    onlyIn: /^packages\/core\/src\//,
    pattern: /from\s+["']node:crypto["']/,
    message: "`@hyper/core` must not import `node:crypto` (breaks `bun compile --trim`).",
  },
  {
    id: "core-no-literal-constructor",
    severity: "error",
    onlyIn: /^packages\/core\/src\//,
    pattern: /["']constructor["']/,
    message:
      'Literal `"constructor"` in `@hyper/core` breaks `bun compile --trim`; use `CONSTRUCTOR_KEY`.',
  },
  {
    id: "no-direct-xff-read",
    severity: "warn",
    ignoreIn: /^packages\/(core\/src\/http\/client-ip\.ts|proxy\/|arcjet\/)/,
    pattern: /headers\.get\(\s*["']x-forwarded-for["']\s*\)/i,
    message:
      'Read caller IP via `clientIp()` instead of `headers.get("x-forwarded-for")` directly.',
  },
  {
    id: "no-legacy-hyper-tag",
    severity: "error",
    ignoreIn: /^packages\/core\/src\/runtime\/middleware\.ts$/,
    pattern: /\.__hyperTag\b/,
    message: 'Use `tagMiddleware(mw, "@hyper/<pkg>")` instead of mutating `__hyperTag`.',
  },
  {
    id: "no-eager-top-level-headers",
    severity: "warn",
    onlyIn: /^packages\/[^/]+\/src\//,
    pattern: /^(?:export\s+)?const\s+\w+\s*(?::[^=]+)?=\s*new\s+Headers\(/,
    message:
      'Avoid top-level `new Headers(...)` to keep `"sideEffects": false` truthful; initialize lazily.',
  },
  {
    id: "no-raw-error-message-in-response",
    severity: "warn",
    onlyIn: /^packages\/[^/]+\/src\//,
    ignoreIn: /^packages\/(cli|dev-mcp|testing)\//,
    pattern: /Response\.json\([^)]*\berr(?:or)?\.message\b/,
    message:
      "Verify only sanitized `HyperError` messages reach clients, never raw `Error.message`.",
  },
  {
    id: "no-set-cookie-overwrite-in-foreach",
    severity: "warn",
    onlyIn: /^packages\/[^/]+\/src\//,
    pattern: /\.forEach\(\s*\(\s*\w+\s*,\s*\w+\s*\)\s*=>\s*\{?[^}]*\.set\(\s*\w+\s*,\s*\w+\s*\)/,
    allowLine: /set-cookie|copyHeadersSafe|out\[|headers\.set\(/,
    message:
      "Copying `Headers` via `forEach` + `set()` collapses multi-value `Set-Cookie`; check `getSetCookie()` + `append()`.",
  },
]

const ROOT = resolve(process.cwd())

function walkTsFiles(dir: string, out: string[]): void {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    if (
      name === "node_modules" ||
      name === "dist" ||
      name === ".git" ||
      name === "__tests__" ||
      name === "registry-sources"
    ) {
      continue
    }
    const full = join(dir, name)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) walkTsFiles(full, out)
    else if (
      (name.endsWith(".ts") || name.endsWith(".tsx")) &&
      !name.endsWith(".test.ts") &&
      !name.endsWith(".test-d.ts") &&
      !name.endsWith(".d.ts") &&
      !full.endsWith("packages/cli/src/registry/snapshot.ts")
    ) {
      out.push(full)
    }
  }
}

function getDiffFiles(baseRef: string): string[] {
  const proc = Bun.spawnSync(["git", "diff", "--name-only", `${baseRef}...HEAD`], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (proc.exitCode !== 0) {
    throw new Error(`git diff failed: ${proc.stderr.toString().trim()}`)
  }
  return proc.stdout
    .toString()
    .split("\n")
    .map((s) => s.trim())
    .filter(
      (p) =>
        p.startsWith("packages/") &&
        (p.endsWith(".ts") || p.endsWith(".tsx")) &&
        !p.includes("/__tests__/") &&
        !p.endsWith(".test.ts") &&
        !p.endsWith(".test-d.ts") &&
        !p.endsWith(".d.ts") &&
        p !== "packages/cli/src/registry/snapshot.ts",
    )
    .map((p) => join(ROOT, p))
}

function scanFile(absPath: string): Finding[] {
  const rel = relative(ROOT, absPath).replace(/\\/g, "/")
  let text: string
  try {
    text = readFileSync(absPath, "utf8")
  } catch {
    return []
  }
  const lines = text.split("\n")
  const findings: Finding[] = []

  for (const rule of RULES) {
    if (rule.onlyIn && !rule.onlyIn.test(rel)) continue
    if (rule.ignoreIn && rule.ignoreIn.test(rel)) continue
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      const trimmed = line.trim()
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue
      if (!rule.pattern.test(line)) continue
      if (rule.allowLine && rule.allowLine.test(line)) continue
      findings.push({
        severity: rule.severity,
        rule: rule.id,
        file: rel,
        line: i + 1,
        message: rule.message,
        snippet: trimmed.slice(0, 120),
      })
    }
  }
  return findings
}

function main(): void {
  const args = process.argv.slice(2)
  let files: string[] = []

  if (args[0] === "--diff") {
    const baseRef = args[1] ?? "origin/main"
    files = getDiffFiles(baseRef)
  } else if (args.length > 0) {
    for (const arg of args) {
      const abs = resolve(ROOT, arg)
      const st = statSync(abs)
      if (st.isDirectory()) walkTsFiles(abs, files)
      else files.push(abs)
    }
  } else {
    walkTsFiles(join(ROOT, "packages"), files)
  }

  files.sort()
  const findings: Finding[] = []
  for (const f of files) findings.push(...scanFile(f))

  const errors = findings.filter((f) => f.severity === "error")
  const warns = findings.filter((f) => f.severity === "warn")

  console.log(
    `hyper-security-audit scan: ${files.length} source files checked — ${errors.length} error(s), ${warns.length} warning(s)`,
  )
  for (const f of findings) {
    const badge = f.severity === "error" ? "ERROR" : "WARN "
    console.log(`  [${badge}] ${f.rule}  ${f.file}:${f.line}`)
    console.log(`          ${f.message}`)
    console.log(`          > ${f.snippet}`)
  }

  if (errors.length > 0) process.exit(1)
}

main()
