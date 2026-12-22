import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const BIN = join(import.meta.dir, "../bin.ts")
const PACKAGES = join(import.meta.dir, "../../..")
const dir = mkdtempSync(join(tmpdir(), "hyper-openapi-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe("hyper openapi", () => {
  test("uses the converter installed in the project", () => {
    for (const name of ["core", "openapi", "openapi-valibot"]) {
      mkdirSync(join(dir, "src/hyper", name), { recursive: true })
      writeFileSync(
        join(dir, "src/hyper", name, "index.ts"),
        `export * from ${JSON.stringify(join(PACKAGES, name, "src/index.ts"))}\n`,
      )
    }
    writeFileSync(
      join(dir, "src/app.ts"),
      `import { Hyper, ok } from "./hyper/core/index.ts"
const name = {
  kind: "schema",
  type: "string",
  pipe: [
    { kind: "schema", type: "string" },
    { kind: "validation", type: "min_length", requirement: 3 },
  ],
}
const body = {
  kind: "schema",
  type: "object",
  entries: { name },
  "~standard": { version: 1, vendor: "valibot", validate: (value) => ({ value }) },
}
export default new Hyper().post("/users", { body }, () => ok({}))
`,
    )
    const run = Bun.spawnSync(["bun", BIN, "openapi"], { cwd: dir })
    expect(run.stderr.toString()).toBe("")
    const doc = JSON.parse(run.stdout.toString())
    expect(doc.paths["/users"].post.requestBody.content["application/json"].schema).toEqual({
      type: "object",
      properties: { name: { type: "string", minLength: 3 } },
      required: ["name"],
    })
  })
})
