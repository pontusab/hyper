import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmod, exists, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import pkg from "../../package.json"
import { VERSION } from "../index.ts"

const BIN = join(import.meta.dir, "..", "bin.ts")
let dir = ""
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "create-hyper-")))
  // Stands in for `bunx`: prints its arguments and exits with $FAKE_EXIT.
  const fake = join(dir, "fake", "bunx")
  await Bun.write(fake, '#!/bin/sh\nfor a in "$@"; do echo "$a"; done\nexit "${FAKE_EXIT:-0}"\n')
  await chmod(fake, 0o755)
})
afterAll(() => rm(dir, { recursive: true, force: true }))

async function run(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, BIN, ...args], {
    cwd: dir,
    env: { ...process.env, ...env, PATH: join(dir, "fake") + delimiter + process.env.PATH },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { args: out.trimEnd().split("\n"), out, err, code }
}

describe("create-hyper", () => {
  test("hands the template, folder, and other flags to the CLI", async () => {
    const out = await run(["one", "-t", "api", "--add", "cors,csp", "--no-git", "-y"])
    expect(out.code).toBe(0)
    expect(out.args).toEqual([
      "@usehyper/cli",
      "init",
      "api",
      "--dir",
      join(dir, "one"),
      "--add",
      "cors,csp",
      "--no-git",
      "-y",
    ])
    expect((await run(["--template=ai", "two"])).args).toEqual([
      "@usehyper/cli",
      "init",
      "ai",
      "--dir",
      join(dir, "two"),
    ])
  })

  test("won't touch a folder with files in it, unless forced", async () => {
    await Bun.write(join(dir, "full", "keep.txt"), "mine")
    const refused = await run(["full"])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain("not empty")
    expect(refused.out).toBe("")
    const forced = await run(["full", "--force"])
    expect(forced.code).toBe(0)
    expect(forced.args).toContain("--force")
    expect(await exists(join(dir, "full", "keep.txt"))).toBe(true)
  })

  test("passes the CLI's exit code on", async () => {
    expect((await run(["three"], { FAKE_EXIT: "3" })).code).toBe(3)
  })

  test("--help prints usage, and so does a missing name without a terminal", async () => {
    const help = await run(["--help"])
    expect(help.code).toBe(0)
    expect(help.out).toContain("bun create hyper [name]")
    expect((await run([])).code).toBe(2)
  })

  test("reports the version it was published as", () => {
    expect(VERSION).toBe(pkg.version)
  })
})
