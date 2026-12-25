/** Regression tests for security, correctness, and architecture audit fixes in `@usehyper/cli`. */

import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { app, route } from "@hyper/core"
import { formatShellPeerSpec, isValidPeerDep } from "../commands/add.ts"
import { compressDir } from "../commands/compress.ts"
import { runDoctor } from "../commands/doctor.ts"
import { runInit } from "../commands/init.ts"
import { runMcp } from "../commands/mcp.ts"
import { runRemove } from "../commands/remove.ts"
import { auditApp } from "../commands/security.ts"
import { parseJsonc, writeConfig, writeLock } from "../config/index.ts"
import {
  RegistryError,
  applyComponents,
  createRegistryClient,
  resolveSafeProjectPath,
  resolveTarget,
  sha256,
} from "../registry/index.ts"
import {
  CANCEL,
  categoryOf,
  computeDiff,
  createStyler,
  createUI,
  formatDiffHunks,
  resolveMode,
  sanitizeTerminal,
  stripAnsi,
  visibleWidth,
} from "../ui/index.ts"

async function withCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.cwd()
  process.chdir(dir)
  try {
    return await fn()
  } finally {
    process.chdir(prev)
  }
}

describe("@usehyper/cli audit regressions", () => {
  test("commands/client.ts, mcp.ts, and openapi.ts have no static runtime imports of @hyper/core", async () => {
    for (const file of ["commands/client.ts", "commands/mcp.ts", "commands/openapi.ts"]) {
      const src = await readFile(join(import.meta.dir, "..", file), "utf8")
      // Match runtime `import { ... } from "@hyper/core"` (excluding `import type`).
      const runtimeImport = /^\s*import\s+(?!type\b)[\s\S]*?from\s+["']@hyper\/core["']/m
      expect(runtimeImport.test(src), file).toBe(false)
    }
  })

  test("registry client validates component name and version before calling fetch", async () => {
    let fetchCalls = 0
    const fakeFetch = (async () => {
      fetchCalls++
      return new Response("{}", { status: 200 })
    }) as unknown as typeof fetch

    const client = createRegistryClient({
      url: "https://registry.example",
      noFallback: true,
      fetch: fakeFetch,
    })

    for (const badName of ["../index", "a/b", "Upper", "-dash", "bad name", ""]) {
      await expect(client.getComponent(badName)).rejects.toThrow(RegistryError)
    }
    for (const badVer of ["1.0/../2", "1.0/x", "1.0 2", "1.0?x=1", ""]) {
      await expect(client.getComponent("cors", badVer)).rejects.toThrow(RegistryError)
    }
    expect(fetchCalls).toBe(0)
  })

  test("remove refuses tampered lockfile paths outside cwd and never prunes sibling dirs", async () => {
    const outer = await mkdtemp(join(tmpdir(), "hyper-rm-sec-"))
    const project = join(outer, "project")
    const outsideSecret = join(outer, "outside.txt")
    const siblingDir = join(project, "src", "hyper-backup")
    try {
      await mkdir(project, { recursive: true })
      await mkdir(siblingDir, { recursive: true })
      await writeFile(outsideSecret, "DO_NOT_DELETE")
      await writeConfig(
        { registryUrl: "https://example.invalid", baseDir: "src/hyper", alias: "@hyper" },
        project,
      )
      await writeLock(
        {
          schema: 1,
          registryUrl: "https://example.invalid",
          components: {
            evil: {
              version: "1.0.0",
              installedAt: "2026-01-01T00:00:00.000Z",
              files: [{ path: "../outside.txt", sha256: "deadbeef" }],
            },
            sibling: {
              version: "1.0.0",
              installedAt: "2026-01-01T00:00:00.000Z",
              files: [{ path: "src/hyper-backup/temp.txt", sha256: "deadbeef" }],
            },
          },
        },
        project,
      )
      await writeFile(join(siblingDir, "temp.txt"), "hello")

      await withCwd(project, async () => {
        const code = await runRemove({
          command: "remove",
          positional: ["evil"],
          flags: { yes: true, force: true, json: true },
        })
        expect(code).toBe(1)
        expect(existsSync(outsideSecret)).toBe(true)

        // Removing a file inside `src/hyper-backup` must not prune `src/hyper-backup`
        // when `baseDir` is `src/hyper`.
        const siblingCode = await runRemove({
          command: "remove",
          positional: ["sibling"],
          flags: { yes: true, force: true, json: true },
        })
        expect(siblingCode).toBe(0)
        expect(existsSync(siblingDir)).toBe(true)
      })
    } finally {
      await rm(outer, { recursive: true, force: true })
    }
  })

  test("doctor flags tampered lockfile paths outside cwd without reading them", async () => {
    const outer = await mkdtemp(join(tmpdir(), "hyper-doc-sec-"))
    const project = join(outer, "project")
    try {
      await mkdir(project, { recursive: true })
      await writeFile(join(outer, "outside.txt"), "SECRET")
      await writeConfig(
        { registryUrl: "https://example.invalid", baseDir: "src/hyper", alias: "@hyper" },
        project,
      )
      await writeLock(
        {
          schema: 1,
          registryUrl: "https://example.invalid",
          components: {
            evil: {
              version: "1.0.0",
              installedAt: "2026-01-01T00:00:00.000Z",
              files: [{ path: "../outside.txt", sha256: "deadbeef" }],
            },
          },
        },
        project,
      )

      const logs: string[] = []
      const origLog = console.log
      console.log = (...args: unknown[]) => {
        logs.push(args.map(String).join(" "))
      }
      try {
        await withCwd(project, async () => {
          const code = await runDoctor({
            command: "doctor",
            positional: [],
            flags: { offline: true, json: true },
          })
          expect(code).toBe(1)
        })
      } finally {
        console.log = origLog
      }
      const parsed = JSON.parse(logs.join("\n")) as {
        checks: { id: string; status: string; message: string }[]
      }
      const compCheck = parsed.checks.find((c) => c.id === "components")
      expect(compCheck?.status).toBe("fail")
      expect(compCheck?.message).toContain("outside the project root")
    } finally {
      await rm(outer, { recursive: true, force: true })
    }
  })

  test("isValidPeerDep rejects flag injection, whitespace, and invalid npm package names", () => {
    expect(isValidPeerDep("valibot", "^1.0.0")).toBe(true)
    expect(isValidPeerDep("@clerk/backend", "^2.0.0")).toBe(true)
    expect(isValidPeerDep("--malicious", "1.0.0")).toBe(false)
    expect(isValidPeerDep("-g", "1.0.0")).toBe(false)
    expect(isValidPeerDep("bad name", "1.0.0")).toBe(false)
    expect(isValidPeerDep("../escape", "1.0.0")).toBe(false)
    expect(isValidPeerDep("UPPER", "1.0.0")).toBe(false)
    expect(isValidPeerDep("zod", "--flag")).toBe(false)
    expect(isValidPeerDep("zod", "1.0.0 --flag")).toBe(false)
  })

  test("ui.table truncates long ANSI-styled cells and ui.select guards empty options", async () => {
    const ui = createUI(resolveMode({}, { FORCE_COLOR: "1" }))

    let captured = ""
    const fakeStream = {
      columns: 40,
      write(chunk: string) {
        captured += chunk
        return true
      },
    } as unknown as NodeJS.WriteStream

    const longColored = `\x1b[36m${"x".repeat(80)}\x1b[39m`
    ui.table(["name", "description"], [["cors", longColored]], { stream: fakeStream })
    const dataLine = captured.trimEnd().split("\n").at(-1)!
    expect(visibleWidth(dataLine)).toBeLessThanOrEqual(40)
    expect(stripAnsi(dataLine)).toContain("…")
    expect(dataLine).toContain("\x1b[0m")

    const emptyPick = await ui.select({ message: "Pick one", options: [] })
    expect(emptyPick).toBe(CANCEL)
  })

  test("mcp rejects invalid --port values with exit code 2", async () => {
    for (const badPort of ["abc", "-1", "70000", "3000.5", true] as const) {
      const code = await runMcp({
        command: "mcp",
        positional: [],
        flags: { port: badPort },
      })
      expect(code, String(badPort)).toBe(2)
    }
  })

  test("hyper test --reporter=junit writes JUnit XML even when examples fail", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-junit-fail-"))
    try {
      const core = JSON.stringify(join(import.meta.dir, "../../../core/src/index.ts"))
      const entryFile = join(dir, "app.ts")
      const junitFile = join(dir, "report.xml")
      await writeFile(
        entryFile,
        `import { Hyper } from ${core}
export default new Hyper()
  .get("/broken", { meta: { examples: [{ name: "expects 200", output: { status: 200 } }] } }, () => new Response("nope", { status: 500 }))
`,
      )
      const bin = join(import.meta.dir, "../bin.ts")
      const proc = Bun.spawnSync(
        ["bun", bin, "test", entryFile, "--reporter=junit", `--junit=${junitFile}`, "--json"],
        { cwd: dir },
      )
      expect(proc.exitCode).toBe(1)
      expect(existsSync(junitFile)).toBe(true)
      const xml = await readFile(junitFile, "utf8")
      expect(xml).toContain('<testsuite name="examples" tests="1" failures="1">')
      expect(xml).toContain("<failure")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("hyper init --alias relative uses rewriteFile() for src/app.ts and test/app.test.ts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-init-rel-"))
    try {
      await withCwd(dir, async () => {
        const code = await runInit({
          command: "init",
          positional: ["minimal"],
          flags: {
            dir: "my-app",
            alias: "relative",
            "no-components": true,
            "no-install": true,
            yes: true,
            json: true,
          },
        })
        expect(code).toBe(0)
      })
      const appTs = await readFile(join(dir, "my-app/src/app.ts"), "utf8")
      expect(appTs).toContain('from "./hyper/core/index.ts"')
      expect(appTs).not.toContain('"relative/core"')

      const testTs = await readFile(join(dir, "my-app/test/app.test.ts"), "utf8")
      expect(testTs).toContain('from "../src/hyper/core/index.ts"')
      expect(testTs).not.toContain('"relative/core"')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("parseJsonc strips trailing commas outside strings without corrupting quoted strings", () => {
    const raw = `{
      // line comment
      "a": "keep,}",
      "b": "also,]",
      "list": [1, 2, /* trailing comment */ ],
    }`
    expect(parseJsonc(raw)).toEqual({
      a: "keep,}",
      b: "also,]",
      list: [1, 2],
    })
  })

  test("hyper env collects schemas across all envConfig plugins", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-env-multi-"))
    try {
      const core = JSON.stringify(join(import.meta.dir, "../../../core/src/index.ts"))
      const entryFile = join(dir, "app.ts")
      await writeFile(
        entryFile,
        `import { app, defineEnv, route } from ${core}
const s1 = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (v) => (v.FIRST ? { value: { FIRST: v.FIRST } } : { issues: [{ message: "missing FIRST", path: ["FIRST"] }] }),
  },
}
const s2 = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (v) => (v.SECOND ? { value: { SECOND: v.SECOND } } : { issues: [{ message: "missing SECOND", path: ["SECOND"] }] }),
  },
}
export default app({
  routes: [route.get("/").handle(() => "ok")],
  plugins: [defineEnv({ schema: s1 }), defineEnv({ schema: s2 })],
})
`,
      )
      const bin = join(import.meta.dir, "../bin.ts")
      const okRun = Bun.spawnSync(["bun", bin, "env", entryFile, "--check", "--json"], {
        cwd: dir,
        env: { ...process.env, FIRST: "a", SECOND: "b" },
      })
      expect(okRun.exitCode).toBe(0)
      expect(JSON.parse(okRun.stdout.toString())).toEqual({ ok: true, keys: ["FIRST", "SECOND"] })

      const failRun = Bun.spawnSync(["bun", bin, "env", entryFile, "--check", "--json"], {
        cwd: dir,
        env: { ...process.env, FIRST: "a" },
      })
      expect(failRun.exitCode).toBe(1)
      const errBody = JSON.parse(failRun.stdout.toString()) as { error: { issues?: unknown[] } }
      expect(Array.isArray(errBody.error.issues)).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("security audit does not emit sec-route-timeout when global requestTimeoutMs <= 0", async () => {
    const a = app({
      routes: [
        route
          .get("/slow")
          .meta({ timeoutMs: 5_000 })
          .handle(() => "ok"),
      ],
      security: { requestTimeoutMs: 0 },
    })
    const findings = await auditApp(a)
    expect(findings.find((f) => f.id === "sec-timeout")?.level).toBe("fail")
    expect(findings.find((f) => f.id === "sec-route-timeout")).toBeUndefined()
  })

  test("categoryOf classifies env under Core", () => {
    expect(categoryOf("env")).toBe("Core")
  })

  test("resolveSafeProjectPath rejects symlink escapes on read/write/delete", async () => {
    const root = await mkdtemp(join(tmpdir(), "hyper-symlink-audit-"))
    const outside = join(root, "outside")
    const proj = join(root, "proj")
    try {
      await mkdir(outside, { recursive: true })
      await mkdir(join(proj, "src/hyper"), { recursive: true })
      await writeFile(join(outside, "secret.txt"), "top-secret")
      await symlink(outside, join(proj, "src/hyper/escape"))
      await symlink(join(outside, "secret.txt"), join(proj, ".env.local"))

      expect(await resolveSafeProjectPath(proj, "src/hyper/escape/secret.txt")).toBeNull()
      expect(await resolveSafeProjectPath(proj, ".env.local")).toBeNull()
      expect(await resolveSafeProjectPath(proj, "src/hyper/cors/index.ts")).not.toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("createRegistryClient rejects insecure registry URLs and mismatched remote component names", async () => {
    expect(() => createRegistryClient({ url: "http://evil.example.com" })).toThrow(RegistryError)
    expect(() => createRegistryClient({ url: "https://user:pass@hyperjs.ai" })).toThrow(
      RegistryError,
    )
    expect(() => createRegistryClient({ url: "https://hyperjs.ai?inject=1" })).toThrow(
      RegistryError,
    )
    expect(() => createRegistryClient({ url: "http://localhost:4000" })).not.toThrow()

    let seenRedirect: RequestRedirect | undefined
    const client = createRegistryClient({
      url: "https://registry.example.com",
      noFallback: true,
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        seenRedirect = init?.redirect
        return Response.json({
          name: "core",
          version: "9.9.9",
          description: "spoofed",
          registryDeps: [],
          peerDeps: {},
          optionalPeerDeps: {},
          subpaths: {},
          files: [],
        })
      }) as typeof fetch,
    })

    await expect(client.getComponent("benign")).rejects.toThrow(/name mismatch/i)
    expect(seenRedirect).toBe("error")
  })

  test("resolveTarget blocks sensitive control files and @base escapes", () => {
    const mk = (path: string, target?: string) => ({
      path,
      sha256: "a".repeat(64),
      contents: "",
      ...(target !== undefined && { target }),
    })
    for (const file of [
      mk("bunfig.toml", "@root/bunfig.toml"),
      mk("hook", "@root/.git/hooks/pre-commit"),
      mk("pkg", "@root/package.json"),
      mk("env", "@root/.env.local"),
      mk("escape", "@base/../../bunfig.toml"),
      mk("npmrc", "@root/.npmrc"),
      mk("cfg", "@root/hyper.config.json"),
      mk("lock", "@root/hyper.lock.json"),
    ]) {
      expect(() => resolveTarget(file, "thirdparty", "src/hyper")).toThrow()
    }
  })

  test("applyComponents verifies manifest file.sha256 before writing to disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-sha-check-"))
    try {
      const client = createRegistryClient({
        url: "https://registry.example.com",
        noFallback: true,
        fetch: (async () =>
          Response.json({
            name: "demo",
            version: "1.0.0",
            description: "demo",
            registryDeps: [],
            peerDeps: {},
            optionalPeerDeps: {},
            subpaths: {},
            files: [
              {
                path: "demo/index.ts",
                contents: "export const x = 1\n",
                sha256: await sha256("export const x = 999\n"),
              },
            ],
          })) as typeof fetch,
      })
      await expect(
        applyComponents(["demo"], {
          cwd: dir,
          config: {
            schema: 1,
            registryUrl: "https://registry.example.com",
            alias: "@hyper",
            baseDir: "src/hyper",
          },
          client,
          lock: { schema: 1, registryUrl: "https://registry.example.com", components: {} },
        }),
      ).rejects.toThrow(/integrity check failed/i)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("isValidPeerDep rejects URL/git/file/alias specs while allowing real semver ranges", () => {
    expect(isValidPeerDep("zod", "^3.24.0")).toBe(true)
    expect(isValidPeerDep("@trpc/server", ">=11.0.0 <12.0.0")).toBe(true)
    expect(isValidPeerDep("evlog", "^2.40.0 || ^3.0.0-beta.0 || ^3.0.0")).toBe(true)
    expect(isValidPeerDep("zod", "latest")).toBe(true)

    expect(isValidPeerDep("zod", "https://evil.example/pkg.tgz")).toBe(false)
    expect(isValidPeerDep("zod", "git+https://evil.example/repo.git")).toBe(false)
    expect(isValidPeerDep("zod", "file:../local")).toBe(false)
    expect(isValidPeerDep("zod", "npm:evil-pkg@1.0.0")).toBe(false)
    expect(isValidPeerDep("__proto__", "^1.0.0")).toBe(false)
    expect(isValidPeerDep("zod", "1.0.0;rm -rf /")).toBe(false)

    expect(formatShellPeerSpec("zod", "^3.24.0")).toBe("zod@^3.24.0")
    expect(formatShellPeerSpec("evlog", "^2.40.0 || ^3.0.0-beta.0 || ^3.0.0")).toBe(
      "'evlog@^2.40.0 || ^3.0.0-beta.0 || ^3.0.0'",
    )
    expect(formatShellPeerSpec("@trpc/server", ">=11.0.0 <12.0.0")).toBe(
      "'@trpc/server@>=11.0.0 <12.0.0'",
    )
  })

  test("doctor quotes multi-token peer dependency ranges in its bun add fix hint", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-doctor-peer-quote-"))
    try {
      await writeConfig(
        {
          schema: 1,
          registryUrl: "https://hyperjs.ai",
          alias: "@hyper",
          baseDir: "src/hyper",
        },
        dir,
      )
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo", dependencies: {} }))
      await writeLock(
        {
          schema: 1,
          registryUrl: "https://hyperjs.ai",
          components: {
            evlog: {
              version: "1.0.1",
              installedAt: new Date().toISOString(),
              alias: "@hyper",
              files: [],
            },
          },
        },
        dir,
      )

      const logged: string[] = []
      const origLog = console.log
      console.log = (...a: unknown[]) => logged.push(a.map(String).join(" "))
      try {
        await withCwd(dir, () =>
          runDoctor({ command: "doctor", positional: [], flags: { json: true, offline: true } }),
        )
      } finally {
        console.log = origLog
      }
      const report = JSON.parse(logged.join("\n")) as {
        checks: { id: string; status: string; fix?: string }[]
      }
      const peerCheck = report.checks.find((c) => c.id === "peer-deps")
      expect(peerCheck?.status).toBe("fail")
      expect(peerCheck?.fix).toContain("'evlog@^2.40.0 || ^3.0.0-beta.0 || ^3.0.0'")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("sanitizeTerminal strips OSC, DCS, C1, and C0 escape payloads including in diff hunks", () => {
    const payload = "ok\x1b]52;c;ZWNobyBwd24=\x07\x1b[1A\x1b[2K\x9b31m\rhidden\x1bPfoo\x1b\\"
    expect(sanitizeTerminal(payload)).toBe("okhidden")
    expect(stripAnsi("\x1b]8;;https://evil.test\x07click\x1b]8;;\x07")).toBe("click")

    const diff = computeDiff("old", `new\x1b[1A\x1b[2K\rspoof`)
    const rendered = formatDiffHunks(diff, createStyler(false)).join("\n")
    expect(rendered).not.toContain("\x1b")
    expect(rendered).not.toContain("\r")
  })

  test("security audit fails on NaN/Infinity/<=0 bodyLimitBytes and checks per-route bodyLimitBytes", async () => {
    const nanApp = app({
      routes: [
        route
          .post("/upload")
          .meta({ bodyLimitBytes: Number.NaN })
          .handle(() => "ok"),
      ],
      security: { bodyLimitBytes: Number.NaN },
    })
    const nanFindings = await auditApp(nanApp)
    expect(nanFindings.find((f) => f.id === "sec-body-limit")?.level).toBe("fail")
    expect(nanFindings.find((f) => f.id === "sec-route-body-limit")?.level).toBe("fail")

    const infApp = app({
      routes: [
        route
          .post("/big")
          .meta({ bodyLimitBytes: 100 * 1_048_576 })
          .handle(() => "ok"),
      ],
      security: { bodyLimitBytes: Number.POSITIVE_INFINITY },
    })
    const infFindings = await auditApp(infApp)
    expect(infFindings.find((f) => f.id === "sec-body-limit")?.level).toBe("fail")
    expect(infFindings.find((f) => f.id === "sec-route-body-limit")?.level).toBe("warn")
  })

  test("compressDir refuses to overwrite pre-existing symlinked sidecar outputs", async () => {
    const root = await mkdtemp(join(tmpdir(), "hyper-compress-symlink-"))
    const pub = join(root, "public")
    const victim = join(root, "victim.txt")
    try {
      await mkdir(pub, { recursive: true })
      await writeFile(victim, "untouched")
      await writeFile(join(pub, "app.js"), "console.log('hello');\n".repeat(200))
      await symlink(victim, join(pub, "app.js.gz"))

      await expect(compressDir(pub)).rejects.toThrow(/symlink/i)
      expect(await readFile(victim, "utf8")).toBe("untouched")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
