import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "../args.ts"
import { optimizeApp, runOptimize } from "../commands/optimize.ts"
import { loadApp } from "../load-app.ts"
import { renderAgentReport, renderJsonReport } from "../optimize/format.ts"
import { extractHandlerScopes, maskSource, offsetToLine } from "../optimize/scanner.ts"
import { scanProjectSource } from "../optimize/source-rules.ts"
import { SECURITY_GUARDRAILS } from "../optimize/types.ts"

const REPO_ROOT = resolve(import.meta.dir, "../../../..")
const tempDirs: string[] = []

function makeTempDir(prefix = "hyper-opt-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("optimize scanner (lexer-aware)", () => {
  test("masks comments, strings, template literals, and regexes while preserving line numbers", () => {
    const src = [
      "// readFileSync('/tmp/a')",
      "/* await fetch('x') */",
      'const msg = "readFileSync and new RegExp"',
      "const tpl = `before ${realCall()} after readFileSync`",
      "const re = /readFileSync/g",
      "const real = readFileSync('/tmp/b')",
    ].join("\n")

    const masked = maskSource(src)
    expect(masked.length).toBe(src.length)
    expect(masked.split("\n").length).toBe(src.split("\n").length)
    // Comments, strings, regexes, and literal template text should be masked
    expect(masked.slice(0, masked.indexOf("const real"))).not.toContain("readFileSync")
    // Template expression `${realCall()}` stays intact
    expect(masked).toContain("realCall()")
    // Real call on line 6 stays intact at exact offset
    const idx = masked.indexOf("readFileSync")
    expect(idx).toBeGreaterThan(0)
    expect(offsetToLine(src, idx)).toBe(6)
  })

  test("extracts route handler scopes with accurate method, path, and line numbers", () => {
    const src = [
      'import { Hyper, route } from "@hyper/core"',
      "export const app = new Hyper()",
      '  .get("/users/:id", ({ params }) => {',
      "    return { id: params.id }",
      "  })",
      '  .post("/items", async ({ body }) => {',
      "    return { body }",
      "  })",
      '  .use(route.delete("/items/:id").handle(({ params }) => ({ id: params.id })))',
    ].join("\n")

    const scopes = extractHandlerScopes("src/app.ts", src, maskSource(src))
    expect(scopes.length).toBeGreaterThanOrEqual(3)
    expect(scopes.find((s) => s.verb === "GET" && s.pathLiteral === "/users/:id")?.startLine).toBe(
      3,
    )
    expect(scopes.find((s) => s.verb === "POST" && s.pathLiteral === "/items")?.startLine).toBe(6)
    expect(
      scopes.find((s) => s.verb === "DELETE" && s.pathLiteral === "/items/:id")?.startLine,
    ).toBe(9)
  })
})

describe("optimize source & dependency rules", () => {
  test("catches real implementation bottlenecks and skips safe patterns, tests, and baseDir", async () => {
    const dir = makeTempDir()
    mkdirSync(join(dir, "src/hyper/core"), { recursive: true })
    mkdirSync(join(dir, "src/__tests__"), { recursive: true })

    // User's copied Hyper component in config.baseDir — MUST BE EXCLUDED
    writeFileSync(
      join(dir, "src/hyper/core/index.ts"),
      `export const app = x.get("/internal", () => { readFileSync("/etc/hosts"); return "ok" })`,
    )

    // Test file — MUST BE EXCLUDED
    writeFileSync(
      join(dir, "src/__tests__/app.test.ts"),
      `const app = x.get("/t", () => { readFileSync("/etc/hosts"); return "ok" })`,
    )

    // User's own routes with both true positives and false-positive guards
    writeFileSync(
      join(dir, "src/routes.ts"),
      [
        'import { readFile } from "node:fs/promises"',
        'import { readFileSync } from "node:fs"',
        "export const app = new Hyper()",
        '  .get("/blocking", () => {',
        '    const raw = readFileSync("./data.json", "utf8")',
        "    return { raw }",
        "  })",
        '  .get("/loop", async ({ query }) => {',
        "    const out = []",
        "    for (const id of query.ids) {",
        "      out.push(await loadUser(id))",
        "    }",
        "    // for-await MUST NOT trigger perf-await-in-loop",
        "    for await (const chunk of stream) {",
        "      process(chunk)",
        "    }",
        "    return out",
        "  })",
        '  .get("/waterfall", async () => {',
        "    const user = await fetchUser()",
        "    const team = await fetchTeam()",
        "    // Dependent await MUST NOT trigger perf-sequential-await",
        "    const perms = await fetchPerms(team.id)",
        "    return { user, team, perms }",
        "  })",
        '  .get("/alloc-literal", ({ query }) => {',
        '    const re = new RegExp("^[a-z]+$")',
        "    return { ok: re.test(query.q) }",
        "  })",
        '  .get("/alloc-dynamic", ({ query }) => {',
        "    // Dynamic RegExp MUST NOT trigger perf-hoist-in-handler",
        "    const dyn = new RegExp(query.pattern)",
        "    return { ok: dyn.test(query.q) }",
        "  })",
        '  .get("/alloc-intl", () => {',
        '    const fmt = new Intl.DateTimeFormat("en-US")',
        "    return { now: fmt.format(new Date()) }",
        "  })",
        '  .get("/file-read", async () => {',
        '    const buf = await readFile("./report.pdf")',
        "    return new Response(buf)",
        "  })",
        '  .post("/manual-body", async (c) => {',
        "    const data = await c.req.json()",
        "    const u = new URL(c.req.url)",
        "    await sendEmail(data.email)",
        "    return { ok: true, q: u.searchParams.get('a') }",
        "  })",
      ].join("\n"),
    )

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "sample-app",
        scripts: {
          build: "bun build src/index.ts --outdir dist",
        },
        dependencies: {
          bcryptjs: "^2.4.3",
          uuid: "^10.0.0",
        },
      }),
    )

    const { findings, scannedFiles } = await scanProjectSource(dir, join(dir, "src/routes.ts"))
    expect(scannedFiles).toBe(1) // Only src/routes.ts; src/hyper/* and __tests__/* skipped!

    const ids = new Set(findings.map((f) => f.id))
    expect(ids.has("perf-sync-blocking-io")).toBe(true)
    expect(ids.has("perf-await-in-loop")).toBe(true)
    expect(ids.has("perf-sequential-await")).toBe(true)
    expect(ids.has("perf-hoist-in-handler")).toBe(true)
    expect(ids.has("perf-readfile-response")).toBe(true)
    expect(ids.has("perf-manual-body-parse")).toBe(true)
    expect(ids.has("perf-url-allocation")).toBe(true)
    expect(ids.has("perf-defer-candidate")).toBe(true)
    expect(ids.has("perf-bun-native-dep")).toBe(true)
    expect(ids.has("perf-build-aot")).toBe(true)

    // Verify false-positive guards:
    // 1) Only 1 await-in-loop finding (the `for await` loop was skipped)
    expect(findings.filter((f) => f.id === "perf-await-in-loop")).toHaveLength(1)
    // 2) Only 1 sequential-await finding (user+team flagged; team->perms skipped due to dependency)
    expect(findings.filter((f) => f.id === "perf-sequential-await")).toHaveLength(1)
    // 3) Dynamic RegExp skipped (2 hoist findings: /alloc-literal + /alloc-intl; /alloc-dynamic clean)
    const hoistFindings = findings.filter((f) => f.id === "perf-hoist-in-handler")
    expect(hoistFindings).toHaveLength(2)
    expect(hoistFindings.some((f) => f.route === "GET /alloc-dynamic")).toBe(false)
    // 4) No findings come from src/hyper/ or __tests__/
    expect(findings.every((f) => !f.location?.file.includes("src/hyper"))).toBe(true)
    expect(findings.every((f) => !f.location?.file.includes("__tests__"))).toBe(true)
  })
})

describe("hyper optimize end-to-end & formats", () => {
  test("analyzes a real app with --bench (including meta.examples), --json, --format agent, and --fail-on", async () => {
    const dir = makeTempDir()
    const coreEntry = join(REPO_ROOT, "packages/core/src/index.ts")
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "bench-app", dependencies: { uuid: "^10.0.0" } }),
    )
    mkdirSync(join(dir, "src"), { recursive: true })
    writeFileSync(
      join(dir, "src/app.ts"),
      [
        `import { Hyper, route } from ${JSON.stringify(coreEntry)}`,
        `import { readFileSync } from "node:fs"`,
        "export const app = new Hyper()",
        '  .get("/ping", "pong")',
        '  .get("/const", () => ({ status: "ok" }))',
        '  .use(route.get("/users/:id").example({ input: { params: { id: "42" } } }).handle(({ params }) => ({ id: params.id })))',
        '  .get("/slow", () => {',
        '    const data = readFileSync("/dev/null", "utf8")',
        "    return { len: data.length }",
        "  })",
      ].join("\n"),
    )

    const loaded = await loadApp(join(dir, "src/app.ts"))
    const report = await optimizeApp(loaded!, {
      cwd: dir,
      entry: "src/app.ts",
      bench: true,
      benchIterations: 1200,
      benchWarmup: 200,
    })

    expect(report.schemaVersion).toBe(1)
    expect(report.routes.length).toBe(4)
    expect(report.summary.byTier["native-static"]).toBe(1)
    expect(report.summary.byTier["native-direct-pure"]).toBe(3)
    expect(report.guardrails).toEqual(SECURITY_GUARDRAILS)

    // --bench exercised both static routes AND parameterized route via meta.examples!
    const userRoute = report.routes.find((r) => r.path === "/users/:id")
    expect(userRoute?.bench?.rps).toBeGreaterThan(0)
    expect(userRoute?.bench?.p50_us).toBeGreaterThanOrEqual(0)
    expect(userRoute?.bench?.source).toBe("example")

    // App finding got enriched with file:line from source scan!
    const staticCand = report.findings.find((f) => f.id === "perf-static-route-candidate")
    expect(staticCand?.location?.file).toBe("src/app.ts")
    expect(staticCand?.location?.line).toBe(5)

    // High-impact blocking I/O finding detected
    expect(report.findings.some((f) => f.id === "perf-sync-blocking-io")).toBe(true)

    // Renderers produce valid, distinct outputs
    const jsonText = renderJsonReport(report)
    const parsed = JSON.parse(jsonText)
    expect(parsed.schemaVersion).toBe(1)
    expect(parsed.findings.length).toBe(report.findings.length)

    const agentText = renderAgentReport(report)
    expect(agentText).not.toContain("\x1b[") // strictly zero ANSI
    expect(agentText).toContain("# Hyper Optimize Report")
    expect(agentText).toContain("## Security Guardrails")
    expect(agentText).toContain("perf-sync-blocking-io")

    // --format human renders the on-brand terminal report & --fail-on high returns exit code 1
    const prevCwd = process.cwd()
    const origWrite = process.stdout.write.bind(process.stdout)
    let captured = ""
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString()
      return true
    }) as typeof process.stdout.write
    try {
      process.chdir(dir)
      const humanCode = await runOptimize(
        parseArgs(["optimize", "src/app.ts", "--format", "human", "--no-color"]),
      )
      expect(humanCode).toBe(0)
      expect(captured).toContain("HYPER optimize")
      expect(captured).toContain("native-static")
      expect(captured).toContain("Optimization Hints")

      captured = ""
      const code = await runOptimize(
        parseArgs(["optimize", "src/app.ts", "--json", "--fail-on", "high"]),
      )
      expect(code).toBe(1)
      expect(JSON.parse(captured).schemaVersion).toBe(1)
    } finally {
      process.stdout.write = origWrite
      process.chdir(prevCwd)
    }
  })

  test("auto-selects agent format when CURSOR_AGENT=1 is set", async () => {
    const dir = makeTempDir()
    const coreEntry = join(REPO_ROOT, "packages/core/src/index.ts")
    mkdirSync(join(dir, "src"), { recursive: true })
    writeFileSync(
      join(dir, "src/app.ts"),
      `import { Hyper } from ${JSON.stringify(coreEntry)}\nexport const app = new Hyper().get("/ping", "pong")\n`,
    )

    const prevCwd = process.cwd()
    const prevEnv = process.env.CURSOR_AGENT
    process.env.CURSOR_AGENT = "1"
    let captured = ""
    const origWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString()
      return true
    }) as typeof process.stdout.write
    try {
      process.chdir(dir)
      const code = await runOptimize(parseArgs(["optimize", "src/app.ts"]))
      expect(code).toBe(0)
    } finally {
      process.stdout.write = origWrite
      process.chdir(prevCwd)
      if (prevEnv === undefined) delete process.env.CURSOR_AGENT
      else process.env.CURSOR_AGENT = prevEnv
    }

    expect(captured).toContain("# Hyper Optimize Report")
    expect(captured).not.toContain("\x1b[")
  })
})

describe("real example app pressure tests (zero false-positive noise)", () => {
  test("apps/examples/workspace-api produces high-signal findings without nagging about cors/log/c.ctx", async () => {
    const exampleDir = join(REPO_ROOT, "apps/examples/workspace-api")
    const loaded = await loadApp(join(exampleDir, "src/app.ts"))
    const report = await optimizeApp(loaded!, {
      cwd: exampleDir,
      entry: "src/app.ts",
    })

    expect(report.routes.length).toBeGreaterThan(0)
    // Must NEVER nag about intentional cors() or c.ctx handler shape
    expect(report.findings.some((f) => f.id === "perf-pre-route-cliff")).toBe(false)
    expect(report.findings.some((f) => f.id === "perf-handler-shape")).toBe(false)
    // Must NOT weaken security defaults in any finding fix
    for (const f of report.findings) {
      expect(f.fix.toLowerCase()).not.toContain("rejectprotokeys: false")
      expect(f.fix.toLowerCase()).not.toContain("remove cors")
    }
  })

  test("apps/examples/ai analyzes cleanly with zero bogus preRoute/handler-shape alerts", async () => {
    const exampleDir = join(REPO_ROOT, "apps/examples/ai")
    const loaded = await loadApp(join(exampleDir, "src/app.ts"))
    const report = await optimizeApp(loaded!, {
      cwd: exampleDir,
      entry: "src/app.ts",
    })

    expect(report.routes.length).toBeGreaterThan(0)
    expect(report.findings.some((f) => f.id === "perf-pre-route-cliff")).toBe(false)
    expect(report.findings.some((f) => f.id === "perf-handler-shape")).toBe(false)
  })
})
