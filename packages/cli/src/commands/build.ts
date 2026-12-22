import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { basename, dirname, extname, join, relative, resolve } from "node:path"
import { type ParsedArgs, boolFlag, isJson, stringFlag } from "../args.ts"
import { resolveEntry } from "../entry.ts"
import { loadApp } from "../load-app.ts"
import { createUI, formatBytes, formatDuration, resolveMode } from "../ui/index.ts"

/**
 * `hyper build` — compile ahead-of-time via `bun compile`, trimmed by default.
 */
export async function runBuild(args: ParsedArgs): Promise<number> {
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)
  const t0 = performance.now()

  const entry = await resolveEntry(args.positional)
  if (!entry) {
    if (isJson(args.flags)) console.log(JSON.stringify({ error: "no entry file found" }))
    else {
      ui.error("No entry file found", {
        detail: "Tried src/app.ts, app.ts, src/index.ts, index.ts",
        hint: `Pass an explicit path: ${ui.err.cmd("hyper build src/app.ts")}`,
      })
    }
    return 2
  }
  const outDir = stringFlag(args.flags, "outDir", "out-dir", "out") ?? "dist"
  const absOut = resolve(process.cwd(), outDir)
  await mkdir(absOut, { recursive: true })

  if (typeof Bun === "undefined") {
    ui.error("hyper build requires Bun", { hint: "Run this command with Bun >= 1.5.0." })
    return 2
  }

  const bundle =
    boolFlag(args.flags, "bundle") || boolFlag(args.flags, "minify") || boolFlag(args.flags, "dts")
  const aot = !bundle
  const noCompileRuntime = boolFlag(args.flags, "no-compile-runtime")
  const trim = aot && !boolFlag(args.flags, "no-trim") && !noCompileRuntime
  const smol = boolFlag(args.flags, "smol")
  const strict = boolFlag(args.flags, "strict")
  const minify = boolFlag(args.flags, "minify")
  const dts = boolFlag(args.flags, "dts")
  const explain = args.flags.explain
  const aotOrder = stringFlag(args.flags, "aot-order")
  const aotRecordOrder = boolFlag(args.flags, "aot-record-order")
  const explicitOutfile = stringFlag(args.flags, "outfile")

  if (smol && (bundle || noCompileRuntime)) {
    ui.error("--smol needs a standalone binary", {
      hint: "Drop --bundle / --no-compile-runtime, or start the output with `bun --smol`.",
    })
    return 2
  }

  if (trim && noCompileRuntime) {
    ui.error("--trim cannot be combined with --no-compile-runtime")
    return 2
  }

  const flagsKey = JSON.stringify({
    aot,
    trim,
    noCompileRuntime,
    smol,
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
  const bypassCache = boolFlag(args.flags, "force", "f") || explain !== undefined
  if (!bypassCache && cached?.key === cacheKey) {
    if (isJson(args.flags)) {
      console.log(JSON.stringify(cached.summary))
    } else {
      const s = ui.out
      console.log(
        `${s.green(s.sym.ok)} ${s.bold("build cached")} ${s.gray(s.sym.arrow)} ${s.cyan(relative(process.cwd(), absOut) || absOut)}  ${s.dim(`(key ${cacheKey.slice(0, 8)}, --force to rebuild)`)}`,
      )
    }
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
    if (smol) compileArgs.push("--compile-exec-argv=--smol")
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

  let totalBytes = 0
  for (const a of artifacts) {
    const st = await stat(a).catch(() => null)
    if (st) totalBytes += st.size
  }

  const elapsedMs = Math.round(performance.now() - t0)
  const summary = {
    entry,
    outDir: absOut,
    mode: aot ? "aot" : "bundle",
    artifacts,
    sizeBytes: totalBytes,
    routeCount: app?.routeList.length ?? 0,
    durationMs: elapsedMs,
    cacheKey,
  }
  await writeFile(cacheFile, JSON.stringify({ key: cacheKey, summary }))
  if (isJson(args.flags)) {
    console.log(JSON.stringify(summary))
  } else {
    const s = ui.out
    const relOut = relative(process.cwd(), absOut) || absOut
    console.log(
      `${s.green(s.sym.ok)} ${s.bold("build ok")} ${s.dim(`(${summary.mode})`)} ${s.gray(s.sym.arrow)} ${s.cyan(relOut)}  ${s.dim(formatDuration(elapsedMs))}`,
    )
    console.log(
      `  ${summary.artifacts.length} artifact(s) ${s.dim(`(${formatBytes(totalBytes)})`)}  ${s.dim(s.sym.dot)}  ${summary.routeCount} route(s)`,
    )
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
