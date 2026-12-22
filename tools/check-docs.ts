#!/usr/bin/env bun
/**
 * Type-checks the TypeScript examples in the docs, so renamed exports and options
 * can't linger there.
 *
 * Examples are fragments that use names they don't define, such as `db`. Only errors
 * about Hyper's own API are reported: missing modules and exports, and unknown options
 * or properties. Skip a block with ```ts nocheck.
 */

import { mkdir, rm, symlink } from "node:fs/promises"
import { join, relative, resolve } from "node:path"

const ROOT = resolve(import.meta.dir, "..")
const OUT = join(ROOT, "tools/.docs-check")
const SOURCES = [
  "README.md",
  "docs/*.md",
  "docs/{recipes,security}/**/*.md",
  "packages/*/README.md",
  "packages/cli/registry-sources/**/*.md",
  "apps/website/content/docs/**/*.mdx",
]

/** TypeScript codes for "that name doesn't exist on this API". */
const API_ERRORS = new Set([2305, 2307, 2339, 2353, 2551, 2561, 2614, 2724])

interface Block {
  readonly source: string
  readonly line: number
  readonly code: string
}

function blocksIn(source: string, text: string): Block[] {
  const out: Block[] = []
  let open: { line: number; fence: string; keep: boolean; code: string[] } | null = null
  for (const [i, raw] of text.split("\n").entries()) {
    const fence = /^\s*(`{3,})(.*)$/.exec(raw)
    if (open === null) {
      if (!fence) continue
      const info = fence[2]!.trim()
      const keep = /^tsx?\b/.test(info) && !/\bnocheck\b/.test(info)
      open = { line: i + 1, fence: fence[1]!, keep, code: [] }
    } else if (fence?.[1] === open.fence && fence[2]!.trim() === "") {
      if (open.keep) out.push({ source, line: open.line, code: open.code.join("\n") })
      open = null
    } else {
      open.code.push(raw)
    }
  }
  return out
}

const blocks: Block[] = []
for (const pattern of SOURCES) {
  for await (const file of new Bun.Glob(pattern).scan({ cwd: ROOT, dot: true })) {
    if (file.includes("node_modules")) continue
    blocks.push(...blocksIn(file, await Bun.file(join(ROOT, file)).text()))
  }
}

await rm(OUT, { recursive: true, force: true })
await mkdir(OUT, { recursive: true })
try {
  await Bun.write(
    join(OUT, "tsconfig.json"),
    JSON.stringify({
      extends: "../../tsconfig.base.json",
      compilerOptions: {
        noEmit: true,
        isolatedDeclarations: false,
        declaration: false,
        jsx: "preserve",
        // The root doesn't depend on the packages, so they aren't in `node_modules`.
        paths: await hyperPaths(),
      },
      include: ["*.tsx"],
    }),
  )
  // Bun links every installed package here, whichever workspace asked for it.
  await symlink(join(ROOT, "node_modules/.bun/node_modules"), join(OUT, "node_modules"))
  for (const [i, b] of blocks.entries()) {
    await Bun.write(join(OUT, `${i}.tsx`), `${b.code}\nexport {}\n`)
  }

  // One syntax error stops tsc from checking anything, so drop fragments that aren't whole statements.
  let errors = check()
  const unparsable = new Set(errors.filter((m) => /^1\d{3}$/.test(m[3]!)).map((m) => m[1]!))
  for (const i of unparsable) await rm(join(OUT, `${i}.tsx`))
  if (unparsable.size > 0) errors = check()

  const problems: string[] = []
  for (const m of errors) {
    if (!API_ERRORS.has(Number(m[3]))) continue
    const block = blocks[Number(m[1])]!
    // Examples add their own services to the context.
    if (m[4]!.includes("on type 'AppContext'")) continue
    // App-local modules, such as `./db.ts`, don't exist here.
    if (m[3] === "2307" && !m[4]!.includes("'@hyper/")) continue
    problems.push(`${block.source}:${block.line + Number(m[2])}  ${m[4]}`)
  }
  if (problems.length > 0) {
    console.error(problems.join("\n"))
    console.error(`\n${problems.length} problem(s) in ${blocks.length} examples`)
    process.exitCode = 1
  } else {
    console.log(`checked ${blocks.length - unparsable.size} examples, skipped ${unparsable.size}`)
  }
} finally {
  if (!process.env.KEEP) await rm(OUT, { recursive: true, force: true })
}

/** Each match holds the block index, line, error code and message. */
function check(): RegExpExecArray[] {
  const tsc = Bun.spawnSync(["bunx", "tsc", "-p", OUT, "--pretty", "false"], { cwd: ROOT })
  return tsc.stdout
    .toString()
    .split("\n")
    .map((line) => /(\d+)\.tsx\((\d+),\d+\): error TS(\d+): (.*)$/.exec(line))
    .filter((m) => m !== null)
}

async function hyperPaths(): Promise<Record<string, string[]>> {
  const paths: Record<string, string[]> = {}
  for await (const file of new Bun.Glob("packages/*/package.json").scan({ cwd: ROOT })) {
    const pkg = (await Bun.file(join(ROOT, file)).json()) as {
      name: string
      exports?: Record<string, string | { import?: string }>
    }
    for (const [sub, target] of Object.entries(pkg.exports ?? {})) {
      const entry = typeof target === "string" ? target : target.import
      if (!entry || !pkg.name.startsWith("@hyper/")) continue
      const dir = join(ROOT, file, "..")
      paths[pkg.name + sub.slice(1)] = [`./${relative(OUT, join(dir, entry))}`]
    }
  }
  return paths
}
