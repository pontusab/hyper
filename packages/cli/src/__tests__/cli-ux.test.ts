import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "../args.ts"
import { detectColorDepth, renderBanner } from "../banner.ts"
import { runAdd } from "../commands/add.ts"
import { runDoctor } from "../commands/doctor.ts"
import { runList } from "../commands/list.ts"
import { runRemove } from "../commands/remove.ts"
import { readLock, writeConfig } from "../config/index.ts"
import { TEMPLATES } from "../templates.ts"
import {
  computeDiff,
  resolveMode,
  shortHint,
  stripAnsi,
  suggest,
  truncateAnsi,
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

describe("parseArgs (enhanced)", () => {
  test("splits --key=value flags", () => {
    const a = parseArgs(["init", "--template=production", "--dir=./out", "--yes=true"])
    expect(a.command).toBe("init")
    expect(a.flags.template).toBe("production")
    expect(a.flags.dir).toBe("./out")
    expect(a.flags.yes).toBe(true)
  })

  test("known boolean flags do not consume following positional args", () => {
    const a = parseArgs(["add", "--force", "cors", "--dry-run", "rate-limit"])
    expect(a.command).toBe("add")
    expect(a.flags.force).toBe(true)
    expect(a.flags["dry-run"]).toBe(true)
    expect(a.positional).toEqual(["cors", "rate-limit"])
  })

  test("supports global --cwd / -C before the command", () => {
    const a = parseArgs(["-C", "./my-app", "routes", "--method", "GET"])
    expect(a.command).toBe("routes")
    expect(a.flags.cwd).toBe("./my-app")
    expect(a.flags.method).toBe("GET")
  })

  test("supports -- end-of-flags separator", () => {
    const a = parseArgs(["test", "--", "--grep", "health"])
    expect(a.command).toBe("test")
    expect(a.positional).toEqual(["--grep", "health"])
  })

  test("handles -n as dry-run when non-numeric and count when numeric", () => {
    const dry = parseArgs(["add", "-n", "cors"])
    expect(dry.flags["dry-run"]).toBe(true)
    expect(dry.positional).toEqual(["cors"])

    const bench = parseArgs(["bench", "-n", "5000"])
    expect(bench.flags.n).toBe("5000")
  })
})

describe("resolveMode", () => {
  test("disables interactivity in CI and under detected AI agents", () => {
    const ci = resolveMode({}, { CI: "true" })
    expect(ci.interactive).toBe(false)
    expect(ci.isCI).toBe(true)

    const agent = resolveMode({}, { CURSOR_AGENT: "1" })
    expect(agent.interactive).toBe(false)
    expect(agent.isAgent).toBe(true)
  })

  test("respects NO_COLOR and --no-color and --json", () => {
    const noColor = resolveMode({}, { NO_COLOR: "1", FORCE_COLOR: "1" })
    expect(noColor.colorStdout).toBe(false)

    const flagNoColor = resolveMode({ "no-color": true }, { FORCE_COLOR: "1" })
    expect(flagNoColor.colorStdout).toBe(false)

    const json = resolveMode({ json: true }, { FORCE_COLOR: "1" })
    expect(json.format).toBe("json")
    expect(json.colorStdout).toBe(false)
    expect(json.interactive).toBe(false)
  })
})

describe("UI helpers (ANSI, fuzzy suggest, LCS diff)", () => {
  test("stripAnsi and visibleWidth ignore ANSI escape codes", () => {
    const colored = "\x1b[1m\x1b[36mhyper\x1b[39m\x1b[22m"
    expect(stripAnsi(colored)).toBe("hyper")
    expect(visibleWidth(colored)).toBe(5)
  })

  test("truncateAnsi keeps styles and fits the visible width", () => {
    const colored = "\x1b[36mInstalling core, log, cors, rate-limit\x1b[39m"
    const cut = truncateAnsi(colored, 16)
    expect(visibleWidth(cut)).toBe(16)
    expect(stripAnsi(cut).endsWith("…")).toBe(true)
    expect(cut).toContain("\x1b[36m")
  })

  test("shortHint keeps the first clause of a description", () => {
    expect(shortHint("JWT verification. Also supports JWKS.")).toBe("JWT verification")
    expect(shortHint("OpenAPI spec and docs at /docs — Scalar UI included", 24)).toBe(
      "OpenAPI spec and docs a…",
    )
  })

  test("suggest finds close typos for commands and components", () => {
    expect(suggest("rutes", ["init", "routes", "add", "doctor"])[0]).toBe("routes")
    expect(suggest("aut-jwt", ["core", "auth-jwt", "cors", "rate-limit"])[0]).toBe("auth-jwt")
    expect(suggest("docotr", ["init", "doctor", "diff"])[0]).toBe("doctor")
  })

  test("computeDiff produces a single hunk when inserting a line at the top", () => {
    const expected = ["a", "b", "c", "d", "e", "f", "g"].join("\n")
    const actual = ["NEW", "a", "b", "c", "d", "e", "f", "g"].join("\n")
    const d = computeDiff(expected, actual, 2)
    expect(d.additions).toBe(1)
    expect(d.deletions).toBe(0)
    expect(d.hunks.length).toBe(1)
  })
})

describe("banner", () => {
  test("renders aligned 53-col Unicode wordmark, hairline, and metadata", () => {
    const plain = renderBanner("1.0.1", { color: false, unicode: true })
    const nonEmpty = plain.split("\n").filter((l) => l.trim().length > 0)
    expect(nonEmpty.length).toBe(7)
    for (const line of nonEmpty) {
      expect(line.length).toBe(55)
    }

    const tc = renderBanner("1.0.1", { color: true, unicode: true, depth: "truecolor" })
    expect(tc).toContain("\x1b[38;2;")
    expect(stripAnsi(tc)).toBe(plain)
  })

  test("falls back to ASCII on TERM=dumb and respects NO_COLOR", () => {
    const ascii = renderBanner("1.0.1", { color: false, unicode: false })
    expect(ascii).not.toContain("█")
    expect(ascii).toContain("##")
    expect(detectColorDepth({ NO_COLOR: "1", COLORTERM: "truecolor" })).toBe("none")
    expect(detectColorDepth({ COLORTERM: "truecolor" })).toBe("truecolor")
  })
})

describe("templates", () => {
  test("ships minimal, api, ai, and production templates with valid JSON package.json and DOM libs", () => {
    for (const name of ["minimal", "api", "ai", "production"] as const) {
      const tpl = TEMPLATES[name]
      expect(tpl).toBeDefined()
      expect(tpl!.label.length).toBeGreaterThan(0)
      expect(tpl!.description.length).toBeGreaterThan(0)
      expect(tpl!.files["tsconfig.json"]).toContain('"DOM"')
      expect(tpl!.files["tsconfig.json"]).toContain('"DOM.Iterable"')
      expect(() => JSON.parse(tpl!.files["package.json"]!)).not.toThrow()
    }
  })
})

describe("hyper doctor --fix", () => {
  test("detects missing DOM libs and alias in tsconfig.json and repairs with --fix", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-doctor-"))
    await writeConfig(
      { registryUrl: "https://example.invalid", baseDir: "src/hyper", alias: "@hyper" },
      dir,
    )
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2024", lib: ["ES2024"] } }, null, 2),
    )

    await withCwd(dir, async () => {
      const failCode = await runDoctor({
        command: "doctor",
        positional: [],
        flags: { offline: true, json: true },
      })
      expect(failCode).toBe(1)

      await runDoctor({
        command: "doctor",
        positional: [],
        flags: { offline: true, fix: true, json: true },
      })
    })

    const patched = JSON.parse(await readFile(join(dir, "tsconfig.json"), "utf8")) as {
      compilerOptions: { lib: string[]; paths: Record<string, string[]> }
    }
    expect(patched.compilerOptions.lib).toContain("DOM")
    expect(patched.compilerOptions.lib).toContain("DOM.Iterable")
    expect(patched.compilerOptions.paths["@hyper/*"]).toEqual([
      "./src/hyper/*",
      "./src/hyper/*/index.ts",
    ])
  })
})

describe("hyper remove", () => {
  test("removes a leaf component and refuses to remove a required dependency without --force", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-rm-"))
    await writeConfig(
      { registryUrl: "https://example.invalid", baseDir: "src/hyper", alias: "@hyper" },
      dir,
    )
    await withCwd(dir, async () => {
      await runAdd({ command: "add", positional: ["cors"], flags: { offline: true } })

      // core is required by cors -> must refuse without --force
      const blocked = await runRemove({
        command: "remove",
        positional: ["core"],
        flags: { yes: true },
      })
      expect(blocked).toBe(1)

      // cors is a leaf -> removes cleanly
      const ok = await runRemove({
        command: "remove",
        positional: ["cors"],
        flags: { yes: true },
      })
      expect(ok).toBe(0)

      const existsAfter = await stat(join(dir, "src/hyper/cors/index.ts"))
        .then(() => true)
        .catch(() => false)
      expect(existsAfter).toBe(false)

      const lock = await readLock(dir)
      expect(lock.components.cors).toBeUndefined()
      expect(lock.components.core).toBeDefined()
    })
  })
})

describe("spinner", () => {
  test("redraws a long status on one line instead of wrapping", async () => {
    const cols = 40
    const fixture = join(import.meta.dir, "spinner-fixture.ts")
    const chunks: Uint8Array[] = []
    const proc = Bun.spawn([process.execPath, fixture], {
      cwd: tmpdir(),
      env: {
        PATH: process.env.PATH,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        FORCE_COLOR: "1",
      },
      terminal: {
        cols,
        rows: 12,
        data(_terminal, data) {
          chunks.push(data)
        },
      },
    })
    const code = await proc.exited
    const raw = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8")
    expect(code).toBe(0)
    expect(raw).toContain("\x1b[2K")
    expect(raw).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/)

    for (const part of raw.split("\x1b[2K").slice(1)) {
      const line = stripAnsi(part.split("\n")[0] ?? "").replace(/\r/g, "")
      if (!/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line) && !line.includes("Installing")) continue
      expect(visibleWidth(line)).toBeLessThanOrEqual(cols - 1)
    }
  })
})

describe("CLI perf telemetry output", () => {
  test("hyper add --info prints perf line and hyper list --json includes perf", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-perf-cli-"))
    const logs: string[] = []
    const origLog = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "))
    }
    try {
      await withCwd(dir, async () => {
        const infoCode = await runAdd(parseArgs(["add", "cors", "--info", "--offline"]))
        expect(infoCode).toBe(0)
        const infoOut = stripAnsi(logs.join("\n"))
        expect(infoOut).toContain("perf:")
        expect(infoOut).toContain("µs/req")
        expect(infoOut).toContain("KB min")

        logs.length = 0
        const listCode = await runList(parseArgs(["list", "cors", "--json", "--offline"]))
        expect(listCode).toBe(0)
        const items = JSON.parse(logs.join("\n")) as {
          name: string
          perf?: { tier: string; bundle: { minKb: number }; runtime: { overheadUs: number | null } }
        }[]
        const cors = items.find((i) => i.name === "cors")
        expect(cors?.perf?.tier).toBe("sub-us")
        expect(cors?.perf?.bundle.minKb).toBeGreaterThan(0)
        expect(typeof cors?.perf?.runtime.overheadUs).toBe("number")
      })
    } finally {
      console.log = origLog
    }
  })
})
