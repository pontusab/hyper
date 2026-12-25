import { describe, expect, test } from "bun:test"
import { Hyper, ok, parseEnv } from "../index.ts"
import type { StandardSchemaV1, StandardSchemaV1Issue } from "../index.ts"

const failing = (...issues: StandardSchemaV1Issue[]): StandardSchemaV1 => ({
  "~standard": { version: 1, vendor: "test", validate: () => ({ issues }) },
})

describe("Standard Schema issue paths", () => {
  test("400 responses accept plain keys and { key } segments", async () => {
    const body = failing(
      { message: "bad", path: [{ key: "items" }, { key: 0 }] },
      { message: "bad", path: ["name"] },
      { message: "bad" },
    )
    const app = new Hyper().post("/", { body }, () => ok({}))
    const res = await app.fetch(
      new Request("http://x/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    )
    const json = (await res.json()) as { error: { details: { issues: { path: string[] }[] } } }
    expect(res.status).toBe(400)
    expect(json.error.details.issues.map((i) => i.path)).toEqual([["items", "0"], ["name"], []])
  })
})

describe("env errors", () => {
  const url = "postgres//admin:hunter2@db"

  test.each([
    ["Valibot", `Invalid URL: Received "${url}"`, "Invalid URL: Received [redacted]"],
    ["ArkType", `must be a URL (was "${url}")`, "must be a URL (was [redacted])"],
    ["unquoted", `bad value ${url}`, "bad value [redacted]"],
  ])("%s messages name the variable but not its value", async (_name, message, expected) => {
    const schema = failing({ message, path: [{ key: "DATABASE_URL" }] })
    const error = await parseEnv([schema], { DATABASE_URL: url }).catch((e: Error) => e)
    expect((error as Error).message).toContain(`DATABASE_URL: ${expected}`)
    expect(JSON.stringify(error)).not.toContain("hunter2")
  })

  test("the HTTP 503 body does not contain the value", async () => {
    const schema = failing({ message: `Received "${url}"`, path: [{ key: "DATABASE_URL" }] })
    const app = new Hyper().env({ schema, source: { DATABASE_URL: url } }).get("/", "ok")
    const res = await app.fetch(new Request("http://x/"))
    expect(res.status).toBe(503)
    expect(res.headers.get("retry-after")).toBe("1")
    expect(await res.text()).not.toContain("hunter2")
  })

  test("expected values and lengths stay readable", async () => {
    const schema = failing(
      { message: 'Expected ("dev" | "prod") but received "x"', path: ["MODE"] },
      { message: "Expected >=32 but received 5", path: ["SECRET"] },
    )
    const error = await parseEnv([schema], { MODE: "x", SECRET: "12345" }).catch((e: Error) => e)
    expect((error as Error).message).toContain('Expected ("dev" | "prod") but received [redacted]')
    expect((error as Error).message).toContain("Expected >=32 but received 5")
  })
})
