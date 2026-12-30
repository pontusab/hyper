/**
 * Core is copied into projects that keep TypeScript's default
 * `exactOptionalPropertyTypes: false`, where a conditional spread widens optional
 * `Bun.serve` properties to `| undefined` and matches neither branch of Bun's
 * exclusive option unions. Every `Bun.serve` call site has to type-check there.
 */
import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "../../../..")
const coreConfig = join(root, "packages/core/tsconfig.json")
const tsc = join(root, "node_modules/typescript/bin/tsc")

test("Bun.serve call sites type-check without exactOptionalPropertyTypes", () => {
  expect(existsSync(tsc)).toBe(true)
  const run = Bun.spawnSync(
    [process.execPath, tsc, "-p", coreConfig, "--exactOptionalPropertyTypes", "false", "--noEmit"],
    { cwd: root },
  )
  const output = `${run.stdout.toString()}${run.stderr.toString()}`.trim()
  expect(output).toBe("")
  expect(run.exitCode).toBe(0)
}, 120_000)
