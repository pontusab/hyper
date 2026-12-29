/** `update` and `remove` mustn't lose code, and `build` mustn't ship an old version. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runAdd } from "../commands/add.ts"
import { runDiff } from "../commands/diff.ts"
import { runDoctor } from "../commands/doctor.ts"
import { runRemove } from "../commands/remove.ts"
import { runUpdate } from "../commands/update.ts"
import { readLock, writeConfig, writeLock } from "../config/index.ts"
import { type RegistryComponent, compareVersions, sha256 } from "../registry/index.ts"

const previous = process.cwd()
let dir = ""
let output: string[] = []
let spies: { mockRestore(): void }[] = []

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "hyper-safe-")))
  process.chdir(dir)
  output = []
  const record = (...args: unknown[]) => void output.push(args.join(" "))
  spies = [
    spyOn(console, "log").mockImplementation(record),
    spyOn(console, "error").mockImplementation(record),
    spyOn(process.stderr, "write").mockImplementation(((text: string) => {
      record(text)
      return true
    }) as never),
  ]
  await writeConfig(
    { registryUrl: "https://x.invalid", baseDir: "src/hyper", alias: "@hyper" },
    dir,
  )
})
afterEach(async () => {
  for (const spy of spies) spy.mockRestore()
  process.chdir(previous)
  await rm(dir, { recursive: true, force: true })
})

type Flags = Record<string, string | boolean>
const run = (
  command: (args: { command: string; positional: string[]; flags: Flags }) => Promise<number>,
  positional: string[],
  flags: Flags = {},
) => command({ command: "", positional, flags: { offline: true, yes: true, ...flags } })
const setVersion = async (name: string, version: string) => {
  const lock = await readLock(dir)
  const components = { ...lock.components, [name]: { ...lock.components[name]!, version } }
  await writeLock({ ...lock, components }, dir)
}
const versionOf = async (name: string) => (await readLock(dir)).components[name]?.version

test("compareVersions()", () => {
  const sorted = ["0.9.9", "1.0.0-beta.2", "1.0.0-beta.10", "1.0.0", "1.2.0", "1.10.0", "2.0.0"]
  for (let i = 1; i < sorted.length; i++) {
    expect(compareVersions(sorted[i - 1]!, sorted[i]!)).toBeLessThan(0)
    expect(compareVersions(sorted[i]!, sorted[i - 1]!)).toBeGreaterThan(0)
  }
  expect(compareVersions("1.0.0", "1.0.0+build")).toBe(0)
})

describe("an older registry", () => {
  test("update keeps what's installed and says so", async () => {
    await run(runAdd, ["cors"])
    await setVersion("cors", "99.0.0")
    expect(await run(runUpdate, [])).toBe(0)
    expect(await versionOf("cors")).toBe("99.0.0")
    expect(Bun.stripANSI(output.join("\n"))).toContain("Kept cors 99.0.0")
    expect(output.join("\n")).not.toContain("Everything is up-to-date")

    output = []
    await run(runUpdate, ["cors"], { json: true })
    expect(JSON.parse(output.join(""))).toMatchObject({
      updated: [],
      older: [{ name: "cors", installed: "99.0.0" }],
    })
  })

  test("a dependency isn't downgraded along the way", async () => {
    await run(runAdd, ["cors"])
    await setVersion("core", "99.0.0")
    await setVersion("cors", "0.0.1")
    const coreFile = join(dir, "src/hyper/core/index.ts")
    await appendFile(coreFile, "// from 99.0.0\n")
    expect(await run(runUpdate, [], { force: true })).toBe(0)
    expect(await versionOf("core")).toBe("99.0.0")
    expect(await versionOf("cors")).not.toBe("0.0.1")
    expect(await readFile(coreFile, "utf8")).toContain("// from 99.0.0")

    expect(await run(runAdd, ["rate-limit"], { force: true })).toBe(0)
    expect(await versionOf("core")).toBe("99.0.0")
    expect(await versionOf("rate-limit")).toBeDefined()
  })
})

describe("remove", () => {
  test("refuses edited files without --force, and removes nothing", async () => {
    await run(runAdd, ["cors"])
    const file = join(dir, "src/hyper/cors/index.ts")
    await appendFile(file, "// mine\n")
    expect(await run(runRemove, ["cors"])).toBe(1)
    expect(await readFile(file, "utf8")).toContain("// mine")
    expect(await versionOf("cors")).toBeDefined()

    output = []
    expect(await run(runRemove, ["cors"], { json: true })).toBe(1)
    expect(JSON.parse(output.join(""))).toEqual({
      error: "conflicts",
      conflicts: [{ path: "src/hyper/cors/index.ts", component: "cors" }],
    })
    expect(await run(runRemove, ["cors"], { force: true })).toBe(0)
    expect(existsSync(file)).toBe(false)
  })

  test("a file that's already gone is no reason to refuse", async () => {
    await run(runAdd, ["cors"])
    await rm(join(dir, "src/hyper/cors/index.ts"))
    expect(await run(runRemove, ["cors"])).toBe(0)
  })
})

test("build picks up a changed import, and a deleted output", async () => {
  await writeFile(join(dir, "value.ts"), 'export const value = "one"\n')
  await writeFile(
    join(dir, "app.ts"),
    'import { value } from "./value.ts"\nconsole.log(value)\nexport default {}\n',
  )
  const build = async () => {
    const bin = join(import.meta.dir, "../bin.ts")
    const p = Bun.spawnSync(["bun", bin, "build", "app.ts", "--bundle"], { cwd: dir })
    expect(p.exitCode).toBe(0)
    return Bun.spawnSync(["bun", join(dir, "dist/app.js")])
      .stdout.toString()
      .trim()
  }
  expect(await build()).toBe("one")
  await writeFile(join(dir, "value.ts"), 'export const value = "two"\n')
  expect(await build()).toBe("two")
  await rm(join(dir, "dist/app.js"))
  expect(await build()).toBe("two")
})

interface MockComponentSpec {
  readonly name: string
  readonly version: string
  readonly registryDeps?: readonly string[]
  readonly peerDeps?: Readonly<Record<string, string>>
  readonly optionalPeerDeps?: Readonly<Record<string, string>>
  readonly envVars?: Readonly<Record<string, string>>
  readonly files: readonly {
    readonly path: string
    readonly target?: string
    readonly contents: string
  }[]
}

async function buildManifest(spec: MockComponentSpec): Promise<RegistryComponent> {
  const files = await Promise.all(
    spec.files.map(async (f) => ({
      path: f.path,
      ...(f.target !== undefined && { target: f.target }),
      contents: f.contents,
      sha256: await sha256(f.contents),
    })),
  )
  return {
    schema: 1,
    name: spec.name,
    version: spec.version,
    description: `${spec.name} test component`,
    registryDeps: spec.registryDeps ?? [],
    peerDeps: spec.peerDeps ?? {},
    optionalPeerDeps: spec.optionalPeerDeps ?? {},
    ...(spec.envVars !== undefined && { envVars: spec.envVars }),
    subpaths: {},
    files,
  }
}

function startMockRegistry(initial: readonly MockComponentSpec[]) {
  let specs = initial
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/r/index.json") {
        return Response.json({
          schema: 1,
          generatedAt: new Date().toISOString(),
          components: specs.map((s) => ({
            name: s.name,
            version: s.version,
            description: `${s.name} test component`,
            registryDeps: s.registryDeps ?? [],
            peerDeps: s.peerDeps ?? {},
            optionalPeerDeps: s.optionalPeerDeps ?? {},
            fileCount: s.files.length,
          })),
        })
      }
      const match = url.pathname.match(/^\/r\/([a-z0-9-]+)\.json$/)
      if (match) {
        const found = specs.find((s) => s.name === match[1])
        if (found) return Response.json(await buildManifest(found))
      }
      return new Response("Not Found", { status: 404 })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    set(next: readonly MockComponentSpec[]) {
      specs = next
    },
    stop() {
      server.stop(true)
    },
  }
}

const runOnline = (
  command: (args: { command: string; positional: string[]; flags: Flags }) => Promise<number>,
  positional: string[],
  flags: Flags = {},
) => command({ command: "", positional, flags: { yes: true, ...flags } })

describe("obsolete-file reconciliation (issue #55)", () => {
  const coreV1: MockComponentSpec = {
    name: "core",
    version: "1.3.1",
    files: [
      {
        path: "core/index.ts",
        contents:
          'export const API_VERSION = 1 as const\nexport { createApp } from "./app.ts"\nexport { dispatch } from "./dispatch.ts"\n',
      },
      {
        path: "core/app.ts",
        contents:
          'import { legacyHelper } from "./legacy/old.ts"\nexport function createApp(): string {\n  return legacyHelper()\n}\n',
      },
      {
        path: "core/dispatch.ts",
        contents:
          'import { API_VERSION } from "./index.ts"\nimport { createApp } from "./app.ts"\nexport function dispatch(): string {\n  const v: 1 = API_VERSION\n  return `${v}:${createApp()}`\n}\n',
      },
      {
        path: "core/legacy/old.ts",
        contents: 'export function legacyHelper(): string {\n  return "v1"\n}\n',
      },
    ],
  }

  // Reorganized layout: old flat files & legacy/ folder removed; new runtime/ folder added.
  // If old app.ts or dispatch.ts remain on disk, `bun check` fails because legacy/old.ts is gone
  // or exports no longer match.
  const coreV2: MockComponentSpec = {
    name: "core",
    version: "1.5.0",
    files: [
      {
        path: "core/index.ts",
        contents: 'export { createApp } from "./runtime/app.ts"\n',
      },
      {
        path: "core/runtime/app.ts",
        contents: 'export function createApp(): string {\n  return "v2"\n}\n',
      },
    ],
  }

  test("reorganized upgrade removes obsolete files, prunes empty dirs, matches dry-run/JSON preview, and passes bun check", async () => {
    const reg = startMockRegistry([coreV1])
    try {
      await writeConfig({ registryUrl: reg.url, baseDir: "src/hyper", alias: "@hyper" }, dir)
      await writeFile(
        join(dir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              target: "ESNext",
              module: "ESNext",
              moduleResolution: "bundler",
              allowImportingTsExtensions: true,
              strict: true,
              noEmit: true,
              paths: { "@hyper/*": ["./src/hyper/*", "./src/hyper/*/index.ts"] },
            },
          },
          null,
          2,
        ),
      )
      await mkdir(join(dir, "src"), { recursive: true })
      await writeFile(
        join(dir, "src/main.ts"),
        'import { createApp } from "@hyper/core"\nexport const out: string = createApp()\n',
      )

      expect(await runOnline(runAdd, ["core"])).toBe(0)
      expect(existsSync(join(dir, "src/hyper/core/app.ts"))).toBe(true)
      expect(existsSync(join(dir, "src/hyper/core/dispatch.ts"))).toBe(true)
      expect(existsSync(join(dir, "src/hyper/core/legacy/old.ts"))).toBe(true)

      reg.set([coreV2])

      // `hyper diff` surfaces obsolete files before updating.
      output = []
      expect(await runOnline(runDiff, ["core"], { json: true })).toBe(1)
      const diffJson = JSON.parse(output.join("")) as {
        files: { path: string; status: string; modified?: boolean }[]
      }
      const obsoleteInDiff = diffJson.files.filter((f) => f.status === "obsolete")
      expect(obsoleteInDiff.map((f) => f.path)).toEqual([
        "src/hyper/core/app.ts",
        "src/hyper/core/dispatch.ts",
        "src/hyper/core/legacy/old.ts",
      ])
      expect(obsoleteInDiff.every((f) => f.modified === false)).toBe(true)

      // `--dry-run --json` runs the real preflight and previews writes + removals without changing disk.
      output = []
      expect(await runOnline(runUpdate, [], { "dry-run": true, json: true })).toBe(0)
      const dryJson = JSON.parse(output.join("")) as {
        dryRun: boolean
        written: { path: string; reason: string }[]
        removed: { path: string; component: string }[]
      }
      expect(dryJson.dryRun).toBe(true)
      expect(dryJson.written.map((w) => w.path).sort()).toEqual([
        "src/hyper/core/index.ts",
        "src/hyper/core/runtime/app.ts",
      ])
      expect(dryJson.removed.map((r) => r.path)).toEqual([
        "src/hyper/core/app.ts",
        "src/hyper/core/dispatch.ts",
        "src/hyper/core/legacy/old.ts",
      ])
      expect(existsSync(join(dir, "src/hyper/core/app.ts"))).toBe(true)
      expect(existsSync(join(dir, "src/hyper/core/runtime/app.ts"))).toBe(false)
      expect(await versionOf("core")).toBe("1.3.1")

      // Real apply matches dry-run exactly.
      output = []
      expect(await runOnline(runUpdate, [], { json: true })).toBe(0)
      const applyJson = JSON.parse(output.join("")) as typeof dryJson
      expect(applyJson.dryRun).toBe(false)
      expect(applyJson.written).toEqual(dryJson.written)
      expect(applyJson.removed).toEqual(dryJson.removed)

      expect(existsSync(join(dir, "src/hyper/core/app.ts"))).toBe(false)
      expect(existsSync(join(dir, "src/hyper/core/dispatch.ts"))).toBe(false)
      expect(existsSync(join(dir, "src/hyper/core/legacy/old.ts"))).toBe(false)
      expect(existsSync(join(dir, "src/hyper/core/legacy"))).toBe(false)
      expect(existsSync(join(dir, "src/hyper/core/runtime/app.ts"))).toBe(true)
      expect(await versionOf("core")).toBe("1.5.0")

      const lockAfter = await readLock(dir)
      expect(lockAfter.components.core!.files.map((f) => f.path)).toEqual([
        "src/hyper/core/index.ts",
        "src/hyper/core/runtime/app.ts",
      ])

      // Upgraded project typechecks cleanly with `bun check`.
      const typecheck = Bun.spawnSync(["bun", "check"], { cwd: dir })
      expect(typecheck.exitCode).toBe(0)

      // Repeat update is a clean no-op.
      output = []
      expect(await runOnline(runUpdate, [])).toBe(0)
      expect(Bun.stripANSI(output.join("\n"))).toContain("Everything is up-to-date")
    } finally {
      reg.stop()
    }
  })

  test("edited obsolete file blocks dry-run and apply atomically, appears in diff, and removes with --force", async () => {
    const reg = startMockRegistry([coreV1])
    try {
      await writeConfig({ registryUrl: reg.url, baseDir: "src/hyper", alias: "@hyper" }, dir)
      expect(await runOnline(runAdd, ["core"])).toBe(0)

      const editedObsolete = join(dir, "src/hyper/core/dispatch.ts")
      await appendFile(editedObsolete, "// custom local edit\n")
      const lockBefore = await readFile(join(dir, "hyper.lock.json"), "utf8")

      reg.set([coreV2])

      // `hyper diff` marks the obsolete file as locally edited.
      output = []
      expect(await runOnline(runDiff, ["core"], { json: true })).toBe(1)
      const diffJson = JSON.parse(output.join("")) as {
        files: { path: string; status: string; modified?: boolean }[]
      }
      expect(diffJson.files.find((f) => f.path === "src/hyper/core/dispatch.ts")).toMatchObject({
        status: "obsolete",
        modified: true,
      })

      // `--dry-run --json` also catches the conflict instead of silently succeeding.
      output = []
      expect(await runOnline(runUpdate, [], { "dry-run": true, json: true })).toBe(1)
      expect(JSON.parse(output.join(""))).toEqual({
        error: "conflicts",
        conflicts: [
          {
            path: "src/hyper/core/dispatch.ts",
            component: "core",
            reason: "obsolete-modified",
          },
        ],
        dryRun: true,
      })

      // Normal apply aborts before writing any new file or deleting any clean obsolete file.
      output = []
      expect(await runOnline(runUpdate, [])).toBe(1)
      expect(Bun.stripANSI(output.join("\n"))).toContain("removed in new version")
      expect(existsSync(join(dir, "src/hyper/core/runtime/app.ts"))).toBe(false)
      expect(existsSync(join(dir, "src/hyper/core/app.ts"))).toBe(true)
      expect(await readFile(editedObsolete, "utf8")).toContain("// custom local edit")
      expect(await readFile(join(dir, "hyper.lock.json"), "utf8")).toBe(lockBefore)

      // `--force` proceeds cleanly.
      expect(await runOnline(runUpdate, [], { force: true })).toBe(0)
      expect(existsSync(editedObsolete)).toBe(false)
      expect(existsSync(join(dir, "src/hyper/core/app.ts"))).toBe(false)
      expect(existsSync(join(dir, "src/hyper/core/runtime/app.ts"))).toBe(true)
      expect(await versionOf("core")).toBe("1.5.0")
    } finally {
      reg.stop()
    }
  })

  test("transitive upgrade via `hyper add` and deletion-only updates both reconcile files and lock", async () => {
    const corsV1: MockComponentSpec = {
      name: "cors",
      version: "1.0.0",
      registryDeps: ["core"],
      files: [{ path: "cors/index.ts", contents: 'export const cors = "v1"\n' }],
    }
    const slimV1: MockComponentSpec = {
      name: "slim",
      version: "1.0.0",
      files: [
        { path: "slim/index.ts", contents: "export const slim = 1\n" },
        { path: "slim/extra.ts", contents: "export const extra = 1\n" },
      ],
    }
    const slimV2: MockComponentSpec = {
      name: "slim",
      version: "1.0.1",
      files: [{ path: "slim/index.ts", contents: "export const slim = 1\n" }],
    }
    const reg = startMockRegistry([coreV1, corsV1, slimV1])
    try {
      await writeConfig({ registryUrl: reg.url, baseDir: "src/hyper", alias: "@hyper" }, dir)
      expect(await runOnline(runAdd, ["cors", "slim"])).toBe(0)
      expect(existsSync(join(dir, "src/hyper/core/app.ts"))).toBe(true)
      expect(existsSync(join(dir, "src/hyper/slim/extra.ts"))).toBe(true)

      reg.set([coreV2, corsV1, slimV2])

      // Re-adding `cors` transitively upgrades `core` and cleans up its obsolete files.
      output = []
      expect(await runOnline(runAdd, ["cors"], { json: true })).toBe(0)
      const addCorsJson = JSON.parse(output.join("")) as {
        removed: { path: string; component: string }[]
      }
      expect(addCorsJson.removed.map((r) => r.path)).toEqual([
        "src/hyper/core/app.ts",
        "src/hyper/core/dispatch.ts",
        "src/hyper/core/legacy/old.ts",
      ])
      expect(existsSync(join(dir, "src/hyper/core/app.ts"))).toBe(false)

      // Deletion-only upgrade (0 written, 1 removed) still persists the updated lockfile.
      output = []
      expect(await runOnline(runAdd, ["slim"], { json: true })).toBe(0)
      const addSlimJson = JSON.parse(output.join("")) as {
        written: unknown[]
        removed: { path: string }[]
      }
      expect(addSlimJson.written).toEqual([])
      expect(addSlimJson.removed.map((r) => r.path)).toEqual(["src/hyper/slim/extra.ts"])
      expect(existsSync(join(dir, "src/hyper/slim/extra.ts"))).toBe(false)
      expect(await versionOf("slim")).toBe("1.0.1")
      expect((await readLock(dir)).components.slim!.files.map((f) => f.path)).toEqual([
        "src/hyper/slim/index.ts",
      ])
    } finally {
      reg.stop()
    }
  })

  test("shared destinations and cross-component file handoffs are preserved on update and remove", async () => {
    const alphaV1: MockComponentSpec = {
      name: "alpha",
      version: "1.0.0",
      files: [
        { path: "alpha/index.ts", contents: "export const a = 1\n" },
        {
          path: "shared/util.ts",
          target: "@base/shared/util.ts",
          contents: "export const u = 1\n",
        },
      ],
    }
    const betaV1: MockComponentSpec = {
      name: "beta",
      version: "1.0.0",
      files: [{ path: "beta/index.ts", contents: "export const b = 1\n" }],
    }
    // In v2, `shared/util.ts` moves from `alpha` to `beta` (with updated contents).
    const alphaV2: MockComponentSpec = {
      name: "alpha",
      version: "1.1.0",
      files: [{ path: "alpha/index.ts", contents: "export const a = 2\n" }],
    }
    const betaV2: MockComponentSpec = {
      name: "beta",
      version: "1.1.0",
      files: [
        { path: "beta/index.ts", contents: "export const b = 2\n" },
        {
          path: "shared/util.ts",
          target: "@base/shared/util.ts",
          contents: "export const u = 2\n",
        },
      ],
    }
    const reg = startMockRegistry([alphaV1, betaV1])
    try {
      await writeConfig({ registryUrl: reg.url, baseDir: "src/hyper", alias: "@hyper" }, dir)
      expect(await runOnline(runAdd, ["alpha", "beta"])).toBe(0)
      expect(await readFile(join(dir, "src/hyper/shared/util.ts"), "utf8")).toBe(
        "export const u = 1\n",
      )

      reg.set([alphaV2, betaV2])
      output = []
      expect(await runOnline(runUpdate, [], { json: true })).toBe(0)
      const json = JSON.parse(output.join("")) as { removed: { path: string }[] }
      expect(json.removed).toEqual([])
      expect(await readFile(join(dir, "src/hyper/shared/util.ts"), "utf8")).toBe(
        "export const u = 2\n",
      )

      // Now simulate both components owning the same path and remove `alpha`: shared file stays.
      const lock = await readLock(dir)
      const sharedEntry = lock.components.beta!.files.find(
        (f) => f.path === "src/hyper/shared/util.ts",
      )!
      await writeLock(
        {
          ...lock,
          components: {
            ...lock.components,
            alpha: {
              ...lock.components.alpha!,
              files: [...lock.components.alpha!.files, sharedEntry],
            },
          },
        },
        dir,
      )
      expect(await runOnline(runRemove, ["alpha"])).toBe(0)
      expect(existsSync(join(dir, "src/hyper/alpha/index.ts"))).toBe(false)
      expect(existsSync(join(dir, "src/hyper/shared/util.ts"))).toBe(true)
    } finally {
      reg.stop()
    }
  })

  test("already-missing obsolete files do not fail upgrades and are not reported as removed", async () => {
    const reg = startMockRegistry([coreV1])
    try {
      await writeConfig({ registryUrl: reg.url, baseDir: "src/hyper", alias: "@hyper" }, dir)
      expect(await runOnline(runAdd, ["core"])).toBe(0)
      await rm(join(dir, "src/hyper/core/dispatch.ts"))

      reg.set([coreV2])
      output = []
      expect(await runOnline(runUpdate, [], { json: true })).toBe(0)
      const json = JSON.parse(output.join("")) as { removed: { path: string }[] }
      expect(json.removed.map((r) => r.path)).toEqual([
        "src/hyper/core/app.ts",
        "src/hyper/core/legacy/old.ts",
      ])
      expect(await versionOf("core")).toBe("1.5.0")
    } finally {
      reg.stop()
    }
  })

  test("case-only file renames preserve the file on case-insensitive filesystems", async () => {
    const v1: MockComponentSpec = {
      name: "core",
      version: "1.0.0",
      files: [{ path: "core/Helper.ts", contents: "export const n = 1\n" }],
    }
    const v2: MockComponentSpec = {
      name: "core",
      version: "1.0.1",
      files: [{ path: "core/helper.ts", contents: "export const n = 1\n" }],
    }
    const reg = startMockRegistry([v1])
    try {
      await writeConfig({ registryUrl: reg.url, baseDir: "src/hyper", alias: "@hyper" }, dir)
      expect(await runOnline(runAdd, ["core"])).toBe(0)
      reg.set([v2])
      expect(await runOnline(runUpdate, [])).toBe(0)
      const entries = await readdir(join(dir, "src/hyper/core"))
      expect(entries).toEqual(["helper.ts"])
      expect(await readFile(join(dir, "src/hyper/core/helper.ts"), "utf8")).toBe(
        "export const n = 1\n",
      )
    } finally {
      reg.stop()
    }
  })

  test("refuses tampered, symlinked, protected control, and directory obsolete paths before touching disk", async () => {
    const outer = await mkdtemp(join(tmpdir(), "hyper-upd-sec-"))
    const outsideSecret = join(outer, "secret.txt")
    const reg = startMockRegistry([coreV1])
    try {
      await writeFile(outsideSecret, "DO_NOT_DELETE")
      await writeConfig({ registryUrl: reg.url, baseDir: "src/hyper", alias: "@hyper" }, dir)
      await writeFile(join(dir, "package.json"), '{"name":"keep-me"}\n')
      await writeFile(join(dir, ".env"), "SECRET=1\n")
      expect(await runOnline(runAdd, ["core"])).toBe(0)

      const linkPath = join(dir, "src/hyper/core/escape-link.ts")
      await symlink(outsideSecret, linkPath)

      reg.set([coreV2])
      const baseLock = await readLock(dir)

      for (const badPath of [
        "../secret.txt",
        "src/hyper/core/escape-link.ts",
        "package.json",
        ".env",
        "src/hyper/core/legacy",
      ]) {
        await writeLock(
          {
            ...baseLock,
            components: {
              core: {
                ...baseLock.components.core!,
                files: [...baseLock.components.core!.files, { path: badPath, sha256: "deadbeef" }],
              },
            },
          },
          dir,
        )
        const lockBefore = await readFile(join(dir, "hyper.lock.json"), "utf8")
        expect(await runOnline(runUpdate, [], { force: true })).toBe(1)
        expect(existsSync(outsideSecret)).toBe(true)
        expect(existsSync(join(dir, "package.json"))).toBe(true)
        expect(existsSync(join(dir, ".env"))).toBe(true)
        expect(existsSync(join(dir, "src/hyper/core/runtime/app.ts"))).toBe(false)
        expect(await readFile(join(dir, "hyper.lock.json"), "utf8")).toBe(lockBefore)
      }

      // `remove` also blocks protected control files in tampered lockfiles.
      await writeLock(
        {
          ...baseLock,
          components: {
            core: {
              ...baseLock.components.core!,
              files: [{ path: "package.json", sha256: await sha256('{"name":"keep-me"}\n') }],
            },
          },
        },
        dir,
      )
      expect(await runOnline(runRemove, ["core"], { force: true })).toBe(1)
      expect(existsSync(join(dir, "package.json"))).toBe(true)
    } finally {
      reg.stop()
      await rm(outer, { recursive: true, force: true })
    }
  })

  test("doctor warns on pre-existing untracked files under component dirs without touching root files", async () => {
    await run(runAdd, ["core", "agent-rules"])
    await mkdir(join(dir, "src/hyper/core/legacy"), { recursive: true })
    const orphan1 = join(dir, "src/hyper/core/old-app.ts")
    const orphan2 = join(dir, "src/hyper/core/legacy/old.ts")
    await writeFile(orphan1, "// leftover from 1.3.1\n")
    await writeFile(orphan2, "// leftover from 1.3.1\n")
    await mkdir(join(dir, "src"), { recursive: true })
    await writeFile(join(dir, "src/user-app.ts"), "export const ok = true\n")

    output = []
    await run(runDoctor, [], { json: true })
    const report = JSON.parse(output.join("")) as {
      checks: { id: string; status: string; message: string }[]
    }
    const untrackedCheck = report.checks.find((c) => c.id === "untracked-files")
    expect(untrackedCheck).toBeDefined()
    expect(untrackedCheck!.status).toBe("warn")
    expect(untrackedCheck!.message).toContain("2 untracked file(s)")
    expect(untrackedCheck!.message).toContain("src/hyper/core/old-app.ts")
    expect(untrackedCheck!.message).not.toContain("src/user-app.ts")
    expect(existsSync(orphan1)).toBe(true)

    // Once cleaned up, `untracked-files` warning disappears.
    await rm(orphan1)
    await rm(join(dir, "src/hyper/core/legacy"), { recursive: true })
    output = []
    await run(runDoctor, [], { json: true })
    const cleanReport = JSON.parse(output.join("")) as {
      checks: { id: string }[]
    }
    expect(cleanReport.checks.find((c) => c.id === "untracked-files")).toBeUndefined()
  })
})

describe("seamless upgrade UX", () => {
  test("update surfaces newly added transitive deps, missing peerDeps, and new .env.local keys", async () => {
    const appV1: MockComponentSpec = {
      name: "app-mod",
      version: "1.0.0",
      peerDeps: { "already-installed": "^1.0.0" },
      envVars: { EXISTING_KEY: "old" },
      files: [{ path: "app-mod/index.ts", contents: "export const v = 1\n" }],
    }
    const helperV1: MockComponentSpec = {
      name: "helper",
      version: "1.0.0",
      peerDeps: { "new-peer": "^2.0.0" },
      optionalPeerDeps: { "opt-peer": "^1.0.0" },
      envVars: { NEW_API_KEY: "sk_test" },
      files: [{ path: "helper/index.ts", contents: "export const h = 1\n" }],
    }
    const appV2: MockComponentSpec = {
      name: "app-mod",
      version: "1.1.0",
      registryDeps: ["helper"],
      peerDeps: { "already-installed": "^1.0.0" },
      envVars: { EXISTING_KEY: "old" },
      files: [
        { path: "app-mod/index.ts", contents: 'export { h } from "@hyper/helper"\n' },
        { path: "app-mod/extra.ts", contents: "export const extra = 2\n" },
      ],
    }

    const reg = startMockRegistry([appV1])
    try {
      await writeConfig({ registryUrl: reg.url, baseDir: "src/hyper", alias: "@hyper" }, dir)
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ name: "demo", dependencies: { "already-installed": "^1.0.0" } }),
      )
      expect(await runOnline(runAdd, ["app-mod"])).toBe(0)
      await writeFile(join(dir, ".env.local"), "EXISTING_KEY=keep-my-secret\n")

      reg.set([appV2, helperV1])

      // Dry-run JSON reports newly pulled dependency + only the missing peer dep.
      output = []
      expect(await runOnline(runUpdate, [], { "dry-run": true, json: true })).toBe(0)
      const dryJson = JSON.parse(output.join("")) as {
        added: { name: string; version: string }[]
        missingPeerDeps: Record<string, string>
        envVars: { added: string[]; preserved: string[] }
      }
      expect(dryJson.added).toEqual([{ name: "helper", version: "1.0.0" }])
      expect(dryJson.missingPeerDeps).toEqual({ "new-peer": "^2.0.0" })
      expect(dryJson.envVars.added).toEqual(["NEW_API_KEY"])
      expect(dryJson.envVars.preserved).toEqual(["EXISTING_KEY"])

      // Dry-run human output says "would be added" and does not write .env.local yet.
      output = []
      expect(await runOnline(runUpdate, [], { "dry-run": true })).toBe(0)
      const dryText = Bun.stripANSI(output.join("\n"))
      expect(dryText).toContain("1 key(s) would be added to .env.local")
      expect(await readFile(join(dir, ".env.local"), "utf8")).toBe("EXISTING_KEY=keep-my-secret\n")

      // Human output prints new dependency, file breakdown, .env.local additions, optional peers, and bun add hint.
      output = []
      expect(await runOnline(runUpdate, [])).toBe(0)
      const text = Bun.stripANSI(output.join("\n"))
      expect(text).toContain("app-mod  1.0.0")
      expect(text).toContain("+ helper  1.0.0 (new dependency)")
      expect(text).toContain("1 new dependency added")
      expect(text).toContain("NEW_API_KEY")
      expect(text).toContain("preserved 1 existing key(s)")
      expect(text).toContain("optional peers: opt-peer")
      expect(text).toContain("bun add new-peer@^2.0.0")
      expect(text).not.toContain("already-installed")

      // Existing .env.local value was preserved and the new key was appended.
      const envText = await readFile(join(dir, ".env.local"), "utf8")
      expect(envText).toContain("EXISTING_KEY=keep-my-secret")
      expect(envText).toContain("NEW_API_KEY=sk_test")
    } finally {
      reg.stop()
    }
  })

  test("targeted `hyper update <component>` reports transitively updated dependencies", async () => {
    const depV1: MockComponentSpec = {
      name: "base-dep",
      version: "1.0.0",
      files: [{ path: "base-dep/index.ts", contents: "export const b = 1\n" }],
    }
    const depV2: MockComponentSpec = {
      name: "base-dep",
      version: "1.1.0",
      files: [{ path: "base-dep/index.ts", contents: "export const b = 2\n" }],
    }
    const featV1: MockComponentSpec = {
      name: "feat",
      version: "1.0.0",
      registryDeps: ["base-dep"],
      files: [{ path: "feat/index.ts", contents: 'export { b } from "@hyper/base-dep"\n' }],
    }
    const featV2: MockComponentSpec = {
      name: "feat",
      version: "1.1.0",
      registryDeps: ["base-dep"],
      files: [
        {
          path: "feat/index.ts",
          contents: 'export { b } from "@hyper/base-dep"\nexport const f = 2\n',
        },
      ],
    }
    const reg = startMockRegistry([depV1, featV1])
    try {
      await writeConfig({ registryUrl: reg.url, baseDir: "src/hyper", alias: "@hyper" }, dir)
      expect(await runOnline(runAdd, ["feat"])).toBe(0)

      reg.set([depV2, featV2])

      output = []
      expect(await runOnline(runUpdate, ["feat"], { "dry-run": true, json: true })).toBe(0)
      const json = JSON.parse(output.join("")) as {
        updated: { name: string; from: string; to: string }[]
      }
      expect(json.updated).toEqual([
        { name: "feat", from: "1.0.0", to: "1.1.0" },
        { name: "base-dep", from: "1.0.0", to: "1.1.0" },
      ])

      output = []
      expect(await runOnline(runUpdate, ["feat"])).toBe(0)
      const text = Bun.stripANSI(output.join("\n"))
      expect(text).toContain("base-dep  1.0.0")
      expect(text).toContain("(dependency)")
      expect(text).toContain("2 component(s) updated")
    } finally {
      reg.stop()
    }
  })

  test("`hyper add core --diff` and `--view` honor config.runtime without false drift on platform.ts", async () => {
    await writeConfig(
      { registryUrl: "https://x.invalid", baseDir: "src/hyper", alias: "@hyper", runtime: "node" },
      dir,
    )
    expect(await run(runAdd, ["core"])).toBe(0)

    output = []
    expect(await run(runAdd, ["core"], { diff: true })).toBe(0)
    const diffOut = Bun.stripANSI(output.join("\n"))
    expect(diffOut).toContain("same     src/hyper/core/platform.ts")
    expect(diffOut).not.toContain("drift")
    expect(diffOut).not.toContain("@@")

    output = []
    expect(await run(runAdd, ["core"], { view: true })).toBe(0)
    const viewed = Bun.stripANSI(output.join("\n"))
    expect(viewed).toContain("src/hyper/core/platform.ts")
    expect(viewed).toContain('from "./platform/node.ts"')
    expect(viewed).not.toContain('from "./platform/bun.ts"')

    // Cloudflare runtime also produces zero false drift and binds web.ts.
    await writeConfig(
      {
        registryUrl: "https://x.invalid",
        baseDir: "src/hyper",
        alias: "@hyper",
        runtime: "cloudflare",
      },
      dir,
    )
    expect(await run(runAdd, ["core"], { force: true })).toBe(0)
    output = []
    expect(await run(runAdd, ["core"], { diff: true })).toBe(0)
    const cfDiff = Bun.stripANSI(output.join("\n"))
    expect(cfDiff).toContain("same     src/hyper/core/platform.ts")
    expect(cfDiff).not.toContain("drift")
    expect(cfDiff).not.toContain("@@")
  })

  test("update rejects malicious peerDeps, quotes shell-significant ranges, and stays quiet on routine env/peer updates", async () => {
    const v1: MockComponentSpec = {
      name: "svc",
      version: "1.0.0",
      peerDeps: { zod: "^3.24.0" },
      envVars: { SVC_SECRET: "init" },
      files: [{ path: "svc/index.ts", contents: "export const v = 1\n" }],
    }
    const v2: MockComponentSpec = {
      name: "svc",
      version: "1.1.0",
      peerDeps: {
        zod: "^3.24.0",
        "@trpc/server": ">=11.0.0 <12.0.0",
        "--malicious": "1.0.0",
        evil: "https://evil.example/pkg.tgz",
      },
      envVars: { SVC_SECRET: "init" },
      files: [{ path: "svc/index.ts", contents: "export const v = 2\n" }],
    }
    const reg = startMockRegistry([v1])
    try {
      await writeConfig({ registryUrl: reg.url, baseDir: "src/hyper", alias: "@hyper" }, dir)
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ name: "demo", dependencies: { zod: "^3.24.0" } }),
      )
      expect(await runOnline(runAdd, ["svc"])).toBe(0)

      reg.set([v2])

      // JSON only exposes valid missing peer deps and omits unchanged envVars.
      output = []
      expect(await runOnline(runUpdate, [], { "dry-run": true, json: true })).toBe(0)
      const json = JSON.parse(output.join("")) as {
        missingPeerDeps?: Record<string, string>
        envVars?: unknown
      }
      expect(json.missingPeerDeps).toEqual({ "@trpc/server": ">=11.0.0 <12.0.0" })
      expect(json.envVars).toBeUndefined()

      // Human output warns on invalid specs, quotes multi-token semver ranges, and skips preserved-only env noise.
      output = []
      expect(await runOnline(runUpdate, [])).toBe(0)
      const text = Bun.stripANSI(output.join("\n"))
      expect(text).toContain("Skipping invalid peer dependency spec(s)")
      const runLine = text.split("\n").find((l) => l.includes("run:")) ?? ""
      expect(runLine.trim()).toBe("run:  bun add '@trpc/server@>=11.0.0 <12.0.0'")
      expect(runLine).not.toContain("--malicious")
      expect(runLine).not.toContain("https://evil.example")
      expect(text).not.toContain("preserved 1 existing key(s)")
    } finally {
      reg.stop()
    }
  })

  test("update exits 2 on unknown targets instead of claiming everything is up-to-date, and handles malformed/symlinked package.json safely", async () => {
    await run(runAdd, ["cors"])

    output = []
    expect(await run(runUpdate, ["corx"])).toBe(2)
    const missText = Bun.stripANSI(output.join("\n"))
    expect(missText).toContain('Not installed: "corx"')
    expect(missText).toContain("Did you mean:")
    expect(missText).toContain("cors")
    expect(missText).not.toContain("Everything is up-to-date")

    output = []
    expect(await run(runUpdate, ["corx"], { json: true })).toBe(2)
    expect(JSON.parse(output.join(""))).toMatchObject({
      updated: [],
      notInstalled: ["corx"],
    })

    // Malformed or symlinked package.json outside cwd degrades cleanly to null without crashing.
    const outer = await mkdtemp(join(tmpdir(), "hyper-pkg-sec-"))
    try {
      await writeFile(
        join(outer, "package.json"),
        JSON.stringify({ dependencies: { leaked: "1.0.0" } }),
      )
      await symlink(join(outer, "package.json"), join(dir, "package.json"))
      const { readInstalledPackageNames } = await import("../registry/index.ts")
      expect(await readInstalledPackageNames(dir)).toBeNull()

      await rm(join(dir, "package.json"))
      await writeFile(join(dir, "package.json"), "null")
      expect(await readInstalledPackageNames(dir)).toBeNull()
    } finally {
      await rm(outer, { recursive: true, force: true })
    }
  })
})
