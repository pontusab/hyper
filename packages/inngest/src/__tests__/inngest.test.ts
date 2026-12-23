import { describe, expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { Inngest } from "inngest"
import { inngest } from "../index.ts"

describe("@hyper/inngest", () => {
  test("mounts GET/POST/PUT on /api/inngest and serves real Inngest introspection", async () => {
    const client = new Inngest({ id: "hyper-test", isDev: true })
    const hello = client.createFunction(
      { id: "hello-world", triggers: [{ event: "app/hello" }] },
      async () => ({ greeted: true }),
    )

    const app = new Hyper()
      .use(async ({ next }) => {
        const res = (await next()) as Response
        res.headers.set("x-hyper-mw", "ran")
        return res
      })
      .use(inngest({ client, functions: [hello] }))

    // Works even when app.fetch() is called without an explicit Host header.
    const res = await app.fetch(new Request("http://localhost/api/inngest", { method: "GET" }))
    expect(res.status).toBe(200)
    expect(res.headers.get("x-hyper-mw")).toBe("ran")
    const body = (await res.json()) as { function_count?: number; mode?: string }
    expect(body.function_count).toBe(1)
    expect(body.mode).toBe("dev")
  })

  test("does not execute functions on unsigned POST in cloud mode", async () => {
    let ran = false
    const client = new Inngest({
      id: "hyper-prod",
      isDev: false,
      signingKey: "signkey-prod-0123456789abcdef0123456789abcdef",
    })
    const fn = client.createFunction(
      { id: "secret-job", triggers: [{ event: "app/secret" }] },
      async () => {
        ran = true
        return { ok: true }
      },
    )
    const app = new Hyper().use(inngest({ client, functions: [fn] }))

    const res = await app.fetch(
      new Request("http://localhost/api/inngest?fnId=hyper-prod-secret-job&stepId=step", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: { name: "app/secret", data: {} } }),
      }),
    )
    expect(res.ok).toBe(false)
    expect(ran).toBe(false)
  })

  test("supports custom mount path", async () => {
    const client = new Inngest({ id: "hyper-custom", isDev: true })
    const app = new Hyper().use(inngest({ client, functions: [], path: "/internal/inngest" }))

    expect((await app.fetch(new Request("http://localhost/internal/inngest"))).status).toBe(200)
    expect((await app.fetch(new Request("http://localhost/api/inngest"))).status).toBe(404)
  })

  test("rejects relative path without leading slash at boot", () => {
    const client = new Inngest({ id: "hyper-bad", isDev: true })
    expect(() => inngest({ client, functions: [], path: "api/inngest" })).toThrow(TypeError)
  })
})
