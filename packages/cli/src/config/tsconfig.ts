/**
 * Minimal `tsconfig.json` reader/writer aware of JSONC (line + block comments
 * and trailing commas) — many bun/node projects use a JSONC tsconfig.
 *
 * We only need to:
 *   - read `compilerOptions.paths` and `compilerOptions.lib`
 *   - upsert `<alias>/*` mappings under `paths` and ensure DOM libs
 *   - write back as pretty-printed JSON
 *
 * Strategy: read as JSONC into a JS object, mutate, write back with
 * `JSON.stringify(_, null, 2)`. Comments/trailing commas are stripped on
 * write — that's a deliberate trade-off (the user can re-add them) since
 * preserving them losslessly would require a full CST parser.
 */

import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

export interface TsConfig {
  extends?: string
  compilerOptions?: {
    baseUrl?: string
    lib?: string[]
    paths?: Record<string, string[]>
    [k: string]: unknown
  }
  include?: string[]
  exclude?: string[]
  files?: string[]
  [k: string]: unknown
}

function skipWhitespaceAndComments(s: string, start: number): number {
  let i = start
  while (i < s.length) {
    const c = s[i]
    if (c === " " || c === "\t" || c === "\r" || c === "\n") {
      i++
      continue
    }
    if (c === "/" && s[i + 1] === "/") {
      i += 2
      while (i < s.length && s[i] !== "\n") i++
      continue
    }
    if (c === "/" && s[i + 1] === "*") {
      i += 2
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++
      i += 2
      continue
    }
    break
  }
  return i
}

/** Parse JSONC by stripping `//` line comments, `/* *\/` block comments, and trailing commas outside strings. */
export function parseJsonc(input: string): unknown {
  let out = ""
  let i = 0
  while (i < input.length) {
    const c = input[i]
    if (c === '"') {
      // Copy entire string literal (incl. escape sequences) verbatim.
      const start = i
      i++
      while (i < input.length) {
        if (input[i] === "\\") {
          i += 2
          continue
        }
        if (input[i] === '"') {
          i++
          break
        }
        i++
      }
      out += input.slice(start, i)
      continue
    }
    if (c === "/" && input[i + 1] === "/") {
      while (i < input.length && input[i] !== "\n") i++
      continue
    }
    if (c === "/" && input[i + 1] === "*") {
      i += 2
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++
      i += 2
      continue
    }
    if (c === ",") {
      const next = skipWhitespaceAndComments(input, i + 1)
      if (input[next] === "}" || input[next] === "]") {
        i++
        continue
      }
    }
    out += c
    i++
  }
  return JSON.parse(out) as unknown
}

export async function readTsConfig(cwd: string = process.cwd()): Promise<{
  raw: string
  parsed: TsConfig
} | null> {
  const path = resolve(cwd, "tsconfig.json")
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
    throw err
  }
  return { raw, parsed: parseJsonc(raw) as TsConfig }
}

export async function writeTsConfig(config: TsConfig, cwd: string = process.cwd()): Promise<void> {
  const path = resolve(cwd, "tsconfig.json")
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`)
}

/**
 * Add `"<alias>/*": ["./<baseDir>/*", "./<baseDir>/*\/index.ts"]` to
 * `compilerOptions.paths`. Idempotent: if the mapping already exists with
 * the same value, returns the same config unchanged.
 */
export function upsertAlias(
  config: TsConfig,
  alias: string,
  baseDir: string,
): { config: TsConfig; changed: boolean } {
  if (alias === "relative") return { config, changed: false }
  const key = `${alias}/*`
  const dir = baseDir.replace(/\/+$/, "")
  const value = [`./${dir}/*`, `./${dir}/*/index.ts`]
  const existing = config.compilerOptions?.paths?.[key]
  if (existing && JSON.stringify(existing) === JSON.stringify(value)) {
    return { config, changed: false }
  }
  const next: TsConfig = {
    ...config,
    compilerOptions: {
      ...config.compilerOptions,
      paths: { ...config.compilerOptions?.paths, [key]: value },
    },
  }
  return { config: next, changed: true }
}

/**
 * Ensure `compilerOptions.lib` includes `"DOM"` and `"DOM.Iterable"` whenever
 * `lib` is explicitly set (TypeScript omits DOM types when `lib` only lists
 * ES libs, which breaks `bun --check` against `@hyper/core`).
 */
export function ensureDomLibs(config: TsConfig): { config: TsConfig; changed: boolean } {
  const lib = config.compilerOptions?.lib
  if (!Array.isArray(lib)) return { config, changed: false }
  const lower = new Set(lib.map((x) => x.toLowerCase()))
  const missing: string[] = []
  if (!lower.has("dom")) missing.push("DOM")
  if (!lower.has("dom.iterable")) missing.push("DOM.Iterable")
  if (missing.length === 0) return { config, changed: false }
  return {
    config: {
      ...config,
      compilerOptions: {
        ...config.compilerOptions,
        lib: [...lib, ...missing],
      },
    },
    changed: true,
  }
}

/** Convenience: read → upsert alias + ensure DOM libs → write if changed. */
export async function patchTsConfig(
  alias: string,
  baseDir: string,
  cwd: string = process.cwd(),
): Promise<"missing" | "unchanged" | "patched"> {
  const cur = await readTsConfig(cwd)
  if (!cur) return "missing"
  const step1 = upsertAlias(cur.parsed, alias, baseDir)
  const step2 = ensureDomLibs(step1.config)
  if (!step1.changed && !step2.changed) return "unchanged"
  await writeTsConfig(step2.config, cwd)
  return "patched"
}
