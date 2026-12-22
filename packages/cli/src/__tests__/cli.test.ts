import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "../args.ts"
import { TEMPLATES } from "../templates.ts"

describe("cli args parser", () => {
  test("parses command + positional + flags", () => {
    const a = parseArgs(["build", "src/app.ts", "--out", "dist", "--minify"])
    expect(a.command).toBe("build")
    expect(a.positional).toEqual(["src/app.ts"])
    expect(a.flags.out).toBe("dist")
    expect(a.flags.minify).toBe(true)
  })

  test("respects --json", () => {
    const a = parseArgs(["routes", "--json"])
    expect(a.flags.json).toBe(true)
  })

  test("no command returns undefined", () => {
    const a = parseArgs([])
    expect(a.command).toBeUndefined()
  })
})

describe("cli templates", () => {
  test("templates ship with @hyper/* (not @usehyper/*) imports", () => {
    expect(TEMPLATES.minimal).toBeDefined()
    expect(TEMPLATES.minimal!.files["src/app.ts"]).toContain("@hyper/core")
    expect(TEMPLATES.minimal!.files["src/app.ts"]).not.toContain("@usehyper/core")
    expect(TEMPLATES.api).toBeDefined()
    expect(TEMPLATES.api!.files["src/app.ts"]).toContain("@hyper/log")
    expect(TEMPLATES.api!.files["src/app.ts"]).not.toContain("@usehyper/log")
  })

  test("templates patch tsconfig with @hyper/* path mapping", () => {
    expect(TEMPLATES.minimal!.files["tsconfig.json"]).toContain('"@hyper/*"')
    expect(TEMPLATES.minimal!.files["tsconfig.json"]).toContain("./src/hyper/*")
  })

  test("templates include DOM libs so bun --check can type the copied core", () => {
    for (const name of ["minimal", "api"] as const) {
      const tsconfig = TEMPLATES[name]!.files["tsconfig.json"]!
      expect(tsconfig).toContain('"DOM"')
      expect(tsconfig).toContain('"DOM.Iterable"')
    }
  })

  test("templates have no @usehyper/* runtime deps", () => {
    for (const name of ["minimal", "api"] as const) {
      const pkg = JSON.parse(TEMPLATES[name]!.files["package.json"]!) as {
        dependencies?: Record<string, string>
      }
      expect(pkg.dependencies ?? {}).toEqual({})
    }
  })

  test("templates pin @usehyper/cli as a devDependency", () => {
    for (const name of ["minimal", "api"] as const) {
      const pkg = JSON.parse(TEMPLATES[name]!.files["package.json"]!) as {
        devDependencies?: Record<string, string>
      }
      expect(pkg.devDependencies?.["@usehyper/cli"]).toBeDefined()
    }
  })

  test("templates declare which components to install after init", () => {
    expect(TEMPLATES.minimal!.components).toContain("core")
    expect(TEMPLATES.api!.components).toContain("core")
    expect(TEMPLATES.api!.components).toContain("log")
  })
})

describe("hyper build --smol", () => {
  const build = async (dir: string, ...flags: string[]) => {
    const p = Bun.spawn(
      ["bun", join(import.meta.dir, "../bin.ts"), "build", "app.ts", "--force", ...flags],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    )
    const [out, err, code] = await Promise.all([p.stdout.text(), p.stderr.text(), p.exited])
    return { code, output: out + err }
  }

  test("bakes --smol into the binary and rejects non-standalone output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-smol-"))
    try {
      await writeFile(
        join(dir, "app.ts"),
        "console.log(JSON.stringify(process.execArgv))\nexport default {}\n",
      )
      expect((await build(dir, "--smol")).code).toBe(0)
      const run = Bun.spawnSync([join(dir, "dist/app")])
      expect(run.stdout.toString()).toContain("--smol")

      for (const flag of ["--bundle", "--no-compile-runtime"]) {
        const r = await build(dir, "--smol", flag)
        expect(r.code).toBe(2)
        expect(r.output).toContain("--smol needs a standalone binary")
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe("hyper env --check", () => {
  const runEnv = async (
    dir: string,
    extraArgs: string[] = [],
    env: Record<string, string> = {},
  ) => {
    const p = Bun.spawn(
      ["bun", join(import.meta.dir, "../bin.ts"), "env", "app.ts", ...extraArgs],
      { cwd: dir, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" },
    )
    const [out, err, code] = await Promise.all([p.stdout.text(), p.stderr.text(), p.exited])
    return { code, out, err }
  }

  test("does not print process.env secrets when no env schema is declared", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-env-none-"))
    try {
      const core = JSON.stringify(join(import.meta.dir, "../../../core/src/index.ts"))
      await writeFile(
        join(dir, "app.ts"),
        `import { Hyper } from ${core}\nexport default new Hyper().get("/", () => "ok")\n`,
      )
      const r = await runEnv(dir, ["--check"], { DB_PASSWORD: "hunter2-secret-value" })
      expect(r.code).toBe(0)
      expect(r.out).toContain("no env schema")
      expect(r.out + r.err).not.toContain("hunter2-secret-value")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("prints only variable names by default, and values only with --unsafe-print", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-env-schema-"))
    try {
      const core = JSON.stringify(join(import.meta.dir, "../../../core/src/index.ts"))
      await writeFile(
        join(dir, "app.ts"),
        `import { Hyper } from ${core}
const schema = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate(v) {
      const src = v
      if (!src.DB_URL) return { issues: [{ message: "missing", path: ["DB_URL"] }] }
      return { value: { PORT: src.PORT ?? "3000", db: { url: src.DB_URL } } }
    },
  },
}
export default new Hyper({ env: { schema, secrets: ["db.url"] } }).get("/", () => "ok")
`,
      )
      const secret = "postgres://app:hunter2@db/prod"
      const checked = await runEnv(dir, ["--check"], { DB_URL: secret, PORT: "8080" })
      expect(checked.code).toBe(0)
      expect(checked.out).toContain("PORT")
      expect(checked.out).toContain("db.url")
      expect(checked.out + checked.err).not.toContain("hunter2")
      expect(checked.out + checked.err).not.toContain("8080")

      const jsonChecked = await runEnv(dir, ["--check", "--json"], { DB_URL: secret })
      expect(jsonChecked.code).toBe(0)
      expect(JSON.parse(jsonChecked.out)).toEqual({ ok: true, keys: ["PORT", "db.url"] })
      expect(jsonChecked.out).not.toContain("hunter2")

      const unsafe = await runEnv(dir, ["--unsafe-print"], { DB_URL: secret, PORT: "8080" })
      expect(unsafe.code).toBe(0)
      expect(unsafe.out).toContain(secret)

      const invalid = await runEnv(dir, ["--check"], { DB_URL: "" })
      expect(invalid.code).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
