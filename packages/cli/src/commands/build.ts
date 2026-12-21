import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { basename, dirname, extname, join, resolve } from "node:path"
import { type ParsedArgs, isJson } from "../args.ts"
import { resolveEntry } from "../entry.ts"
import { loadApp } from "../load-app.ts"

/**
 * `hyper build` — compile ahead-of-time via `bun compile`, trimmed by default.
 *
 * Flags:
 *   --outDir <dir>           Output directory (default: dist)
 *   --outfile <path>         Explicit output path for the compiled binary
 *   --bundle                 Emit a JS bundle via Bun.build instead of a native binary
 *   --minify                 Minify the JS bundle (implies --bundle)
 *   --dts                    Emit .d.ts declarations via Bun.build({ dts: true }) (implies --bundle)
 *   --no-trim                Keep the full Bun runtime in the compiled binary
 *   --no-compile-runtime     Emit compact AOT artifact without embedding the Bun runtime
 *   --strict                 Pass --disallow-code-generation-from-strings=strict
 *   --explain[=<mode>]       Print Bun AOT diagnostics (text, json, allocations, guards, trim)
 *   --aot-order <file>       Profile-guided AOT layout order file
 *   --aot-record-order       Build an instrumented AOT executable that records layout order
 *   --force                  Bypass the build cache
 *
 * `--aot` and `--trim` are accepted and redundant: both are the default.
 */
export async function runBuild(args: ParsedArgs): Promise<number> {
  const entry = await resolveEntry(args.positional)
  if (!entry) {
    console.error("error: no entry file found")
    return 2
  }
  const outDir = typeof args.flags.outDir === "string" ? args.flags.outDir : "dist"
  const absOut = resolve(process.cwd(), outDir)
  await mkdir(absOut, { recursive: true })

  if (typeof Bun === "undefined") {
    console.error("error: hyper build requires Bun")
    return 2
  }

  const bundle = args.flags.bundle === true || args.flags.minify === true || args.flags.dts === true
  const aot = !bundle
  const noCompileRuntime = args.flags["no-compile-runtime"] === true
  // Trim is the default. `--no-compile-runtime` cannot be combined with it.
  const trim = aot && args.flags["no-trim"] !== true && !noCompileRuntime
  const strict = args.flags.strict === true
  const minify = args.flags.minify === true || args.flags.minify === "true"
  const dts = args.flags.dts === true
  const explain = args.flags.explain
  const aotOrder = typeof args.flags["aot-order"] === "string" ? args.flags["aot-order"] : undefined
  const aotRecordOrder = args.flags["aot-record-order"] === true
  const explicitOutfile = typeof args.flags.outfile === "string" ? args.flags.outfile : undefined

  if (trim && noCompileRuntime) {
    console.error("error: --trim cannot be combined with --no-compile-runtime")
    return 2
  }

  const flagsKey = JSON.stringify({
    aot,
    trim,
    noCompileRuntime,
    strict,
    minify,
    dts,
    aotOrder: aotOrder ?? null,
    aotRecordOrder,
    outfile: explicitOutfile ?? null,
  })
  const cacheKey = await computeCacheKey(entry, flagsKey)
  const cacheFile = join(absOut, ".hyper-cache.json")
  const cached = await readJsonOrNull<{ key: string; summary: unknown }>(cacheFile)
  const bypassCache = args.flags.force === true || explain !== undefined
  if (!bypassCache && cached?.key === cacheKey) {
    if (isJson(args.flags)) console.log(JSON.stringify(cached.summary))
    else console.log(`build cached -> ${absOut} (key ${cacheKey.slice(0, 8)})`)
    return 0
  }

  let artifacts: string[]

  if (aot) {
    const base = basename(entry, extname(entry))
    const defaultOut = noCompileRuntime ? join(absOut, `${base}.bun.aot`) : join(absOut, base)
    const outfile = explicitOutfile ? resolve(process.cwd(), explicitOutfile) : defaultOut
    await mkdir(dirname(outfile), { recursive: true })

    const bootEntry = join(absOut, ".hyper-aot-entry.ts")
    const entryImport = JSON.stringify(entry)
    await writeFile(
      bootEntry,
      `import mod from ${entryImport}\n` +
        `if (mod && typeof mod === "object") {\n` +
        `  if ("listen" in mod && typeof mod.listen === "function" && !("server" in mod && mod.server)) {\n` +
        `    mod.listen()\n` +
        `  } else if ("fetch" in mod && typeof mod.fetch === "function" && !("server" in mod)) {\n` +
        `    Bun.serve({ port: Number(process.env.PORT ?? 3000), ...(mod as Record<string, unknown>) } as Parameters<typeof Bun.serve>[0])\n` +
        `  }\n` +
        `}\n`,
    )

    const compileArgs = ["compile", "--production", `--outfile=${outfile}`]
    if (trim) compileArgs.push("--trim")
    if (noCompileRuntime) compileArgs.push("--no-compile-runtime")
    if (strict) compileArgs.push("--disallow-code-generation-from-strings=strict")
    if (aotOrder) compileArgs.push(`--aot-order=${aotOrder}`)
    if (aotRecordOrder) compileArgs.push("--aot-record-order")
    if (explain === true) compileArgs.push("--explain")
    else if (typeof explain === "string") compileArgs.push(`--explain=${explain}`)
    compileArgs.push(bootEntry)

    let code: number
    try {
      code = await runSpawn("bun", compileArgs)
    } finally {
      await rm(bootEntry, { force: true })
    }
    if (code !== 0) return code
    artifacts = [outfile]
  } else {
    const buildOpts: Record<string, unknown> = {
      entrypoints: [entry],
      outdir: absOut,
      target: "bun",
      format: "esm",
      sourcemap: "linked",
      minify,
    }
    if (dts) buildOpts.dts = true

    const result = await Bun.build(buildOpts as unknown as Parameters<typeof Bun.build>[0])
    if (!result.success) {
      for (const log of result.logs) console.error(log)
      return 1
    }
    artifacts = result.outputs.map((o) => o.path)
  }

  const app = await loadApp(entry)
  if (app) {
    const isNativeEligible = (path: string): boolean => {
      if (path.includes("*")) return false
      const segs = path.split("/")
      for (const seg of segs) {
        if (seg.includes(":") && !/^:[A-Za-z_][A-Za-z0-9_]*$/.test(seg)) return false
      }
      return true
    }
    const graph = {
      routes: app.routeList.map((r) => ({
        method: r.method,
        path: r.path,
        meta: r.meta,
        kind: r.kind,
        nativeEligible: isNativeEligible(r.path),
        staticResponse: r.kind === "static",
      })),
      summary: {
        total: app.routeList.length,
        staticCount: app.routeList.filter((r) => r.kind === "static").length,
        nativeEligibleCount: app.routeList.filter((r) => isNativeEligible(r.path)).length,
      },
    }
    const graphPath = resolve(absOut, "route-graph.json")
    await mkdir(dirname(graphPath), { recursive: true })
    await writeFile(graphPath, JSON.stringify(graph, null, 2))
  }

  const summary = {
    entry,
    outDir: absOut,
    mode: aot ? "aot" : "bundle",
    artifacts,
    routeCount: app?.routeList.length ?? 0,
    cacheKey,
  }
  await writeFile(cacheFile, JSON.stringify({ key: cacheKey, summary }))
  if (isJson(args.flags)) {
    console.log(JSON.stringify(summary))
  } else {
    console.log(`build ok (${summary.mode}) -> ${absOut}`)
    console.log(`  ${summary.artifacts.length} artifact(s), ${summary.routeCount} route(s)`)
  }
  return 0
}

async function computeCacheKey(entry: string, flagsKey: string): Promise<string> {
  const h = createHash("sha256")
  h.update(entry)
  h.update(flagsKey)
  await hashFile(h, entry)
  await hashFile(h, resolve(process.cwd(), "tsconfig.json"))
  await hashFile(h, resolve(process.cwd(), "package.json"))
  await hashFile(h, resolve(process.cwd(), "bun.lock"))
  await hashFile(h, resolve(process.cwd(), "bun.lockb"))
  return h.digest("hex")
}

async function hashFile(h: import("node:crypto").Hash, path: string): Promise<void> {
  try {
    const s = await stat(path)
    h.update(path)
    h.update(s.mtimeMs.toString())
    if (s.size < 1024 * 1024) {
      const buf = await readFile(path)
      h.update(buf)
    }
  } catch {
    h.update(`missing:${path}`)
  }
}

async function readJsonOrNull<T>(path: string): Promise<T | null> {
  try {
    const buf = await readFile(path, "utf8")
    return JSON.parse(buf) as T
  } catch {
    return null
  }
}

function runSpawn(cmd: string, args: readonly string[]): Promise<number> {
  return new Promise<number>((res) => {
    const child = spawn(cmd, [...args], { stdio: "inherit" })
    child.on("exit", (code) => res(code ?? 1))
    child.on("error", () => res(1))
  })
}
