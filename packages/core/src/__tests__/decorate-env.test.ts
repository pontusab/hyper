import { describe, expect, spyOn, test } from "bun:test"
import { app, decorate, defineEnv, getSecretPaths, ok, route, useEnv } from "../index.ts"
import type { StandardSchemaV1 } from "../schema/standard.ts"

// Bare Standard Schema for env
function envSchema(): StandardSchemaV1<unknown, { NODE_ENV: string }> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate(v) {
        const NODE_ENV = (v as { NODE_ENV?: string }).NODE_ENV
        if (typeof NODE_ENV !== "string")
          return { issues: [{ message: "missing", path: ["NODE_ENV"] }] }
        return { value: { NODE_ENV } }
      },
    },
  }
}

describe("decorate + env", () => {
  test("decorate() injects singletons into ctx", async () => {
    const r = route.get("/db").handle(({ ctx }) => {
      const db = ctx.db as { kind: string } | undefined
      return ok({ has: Boolean(db), kind: db?.kind ?? null })
    })
    const a = app({
      routes: [r],
      plugins: [decorate(() => ({ db: { kind: "memory" } }))],
    })
    const res = await a.fetch(new Request("http://localhost/db"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ has: true, kind: "memory" })
  })

  test("env parses and is available via useEnv() and ctx.env", async () => {
    const schema = envSchema()
    const r = route.get("/env").handle(({ ctx }) => {
      const env = useEnv<{ NODE_ENV: string }>()
      return ok({
        NODE_ENV: env.NODE_ENV,
        fromCtx: (ctx as { env: { NODE_ENV: string } }).env.NODE_ENV,
      })
    })
    const a = app({
      routes: [r],
      plugins: [defineEnv({ schema, source: { NODE_ENV: "test" } })],
    })
    const res = await a.fetch(new Request("http://localhost/env"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ NODE_ENV: "test", fromCtx: "test" })
  })

  test("env parse error is logged, and the client gets a generic 503 with Retry-After", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const schema = envSchema()
    const a = app({
      routes: [route.get("/").handle(() => "ok")],
      plugins: [defineEnv({ schema, source: {} })],
    })
    const res = await a.fetch(new Request("http://localhost/"))
    expect(res.status).toBe(503)
    expect(res.headers.get("retry-after")).toBe("1")
    expect(await res.text()).not.toContain("NODE_ENV")
    expect(String(logged.mock.calls[0]?.[1])).toContain("Environment did not match")
    logged.mockRestore()
  })

  test("plugins receive context() and request hooks", async () => {
    const calls: string[] = []
    const plugin = {
      name: "test-plugin",
      context: () => ({ plugged: true }),
      request: {
        before: () => void calls.push("before"),
        after: () => void calls.push("after"),
      },
    }
    const r = route.get("/").handle(() => "ok")
    const a = app({ routes: [r], plugins: [plugin] })
    await a.fetch(new Request("http://localhost/"))
    expect(calls).toEqual(["before", "after"])
  })

  test("env.secrets are attached to parsed env via getSecretPaths()", async () => {
    const schema = envSchema()
    const r = route.get("/env").handle(() => ok({ secrets: getSecretPaths(useEnv()) ?? [] }))
    const a = app({
      routes: [r],
      plugins: [defineEnv({ schema, secrets: ["NODE_ENV"], source: { NODE_ENV: "prod" } })],
    })
    const res = await a.fetch(new Request("http://localhost/env"))
    expect(await res.json()).toEqual({ secrets: ["NODE_ENV"] })
  })

  test("failed plugin boot disposes earlier plugins before retrying", async () => {
    let disposed = 0
    let attempts = 0
    const p1 = {
      name: "first",
      build: () => {},
      dispose: () => {
        disposed++
      },
    }
    const p2 = {
      name: "second",
      build: () => {
        attempts++
        if (attempts === 1) throw new Error("not ready")
      },
    }
    const a = app({ routes: [route.get("/").handle(() => "ok")], plugins: [p1, p2] })
    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      const first = await a.fetch(new Request("http://localhost/"))
      expect(first.status).toBe(503)
      expect(first.headers.get("retry-after")).toBe("1")
      expect(disposed).toBe(1)
      expect((await a.fetch(new Request("http://localhost/"))).status).toBe(200)
    } finally {
      logged.mockRestore()
    }
  })
})
