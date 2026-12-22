/** `update` and `remove` mustn't lose code, and `build` mustn't ship an old version. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runAdd } from "../commands/add.ts"
import { runRemove } from "../commands/remove.ts"
import { runUpdate } from "../commands/update.ts"
import { readLock, writeConfig, writeLock } from "../config/index.ts"
import { compareVersions } from "../registry/index.ts"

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
