import { describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { Hyper } from "@hyper/core"
import { webhookEvents } from "../index.ts"

const KEY = Buffer.from("a-signing-key-of-some-length")
const SECRET = `whsec_${KEY.toString("base64")}`

function signed(event: unknown, { id = "msg_1", age = 0, key = KEY } = {}): Request {
  const body = JSON.stringify(event)
  const ts = Math.floor(Date.now() / 1000) - age
  const sig = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64")
  return new Request("http://local/hooks", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(ts),
      "webhook-signature": `v1,${sig}`,
    },
  })
}

type Mail =
  | { type: "email.sent"; data: { to: string } }
  | { type: "email.bounced" | "email.failed"; data: { reason: string } }

describe("webhookEvents", () => {
  test("calls the handler for the event's type with a typed event and the delivery ID", async () => {
    const seen: string[] = []
    const app = new Hyper().use(
      webhookEvents<Mail>({
        path: "/hooks",
        secret: SECRET,
        on: {
          "email.sent": (e, { id }) => void seen.push(`${id}:${e.data.to}`),
          "email.bounced": (e) => void seen.push(e.data.reason),
        },
      }),
    )
    expect((await app.fetch(signed({ type: "email.sent", data: { to: "a@b.c" } }))).status).toBe(
      200,
    )
    expect(
      (await app.fetch(signed({ type: "email.bounced", data: { reason: "full" } }))).status,
    ).toBe(200)
    expect(seen).toEqual(["msg_1:a@b.c", "full"])
  })

  test("acknowledges types without a handler, including names on Object.prototype", async () => {
    const app = new Hyper().use(webhookEvents({ path: "/hooks", secret: SECRET, on: {} }))
    for (const type of ["other", "constructor", "toString", "__proto__"]) {
      expect((await app.fetch(signed({ type }))).status).toBe(200)
    }
  })

  test("rejects forged, stale, and unsigned deliveries before any handler runs", async () => {
    let calls = 0
    const app = new Hyper().use(
      webhookEvents({ path: "/hooks", secret: SECRET, on: { x: () => void calls++ } }),
    )
    const forged = await app.fetch(signed({ type: "x" }, { key: Buffer.from("wrong") }))
    expect(forged.status).toBe(401)
    expect(await forged.json()).toMatchObject({ error: { code: "invalid_webhook" } })
    expect((await app.fetch(signed({ type: "x" }, { age: 600 }))).status).toBe(401)
    const unsigned = new Request("http://local/hooks", { method: "POST", body: '{"type":"x"}' })
    expect((await app.fetch(unsigned)).status).toBe(401)
    expect(calls).toBe(0)
  })

  test("a failing handler is a 500, so the sender tries again", async () => {
    const app = new Hyper().use(
      webhookEvents({
        path: "/hooks",
        secret: SECRET,
        on: {
          x: () => {
            throw new Error("database is down")
          },
        },
      }),
    )
    const res = await app.fetch(signed({ type: "x" }))
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain("database")
  })

  test("accepts Supabase's v1,whsec_ secrets", async () => {
    const app = new Hyper().use(webhookEvents({ path: "/hooks", secret: `v1,${SECRET}`, on: {} }))
    expect((await app.fetch(signed({ type: "x" }))).status).toBe(200)
  })

  test("limits the payload and refuses an empty secret", async () => {
    const app = new Hyper().use(
      webhookEvents({ path: "/hooks", secret: SECRET, maxBytes: 64, on: {} }),
    )
    expect((await app.fetch(signed({ type: "x", pad: "y".repeat(100) }))).status).toBe(413)
    expect(() => webhookEvents({ path: "/hooks", secret: "", on: {} })).toThrow("secret")
    expect(() => webhookEvents({ path: "/hooks", secret: "whsec_", on: {} })).toThrow("secret")
  })

  test("rejects signed payloads that are not event objects with a string type", async () => {
    const app = new Hyper().use(webhookEvents({ path: "/hooks", secret: SECRET, on: {} }))
    for (const bad of [null, "hello", 42, {}, { type: 123 }]) {
      expect((await app.fetch(signed(bad))).status).toBe(401)
    }
  })

  test("works the same under .listen()", async () => {
    const app = new Hyper().use(webhookEvents({ path: "/hooks", secret: SECRET, on: {} }))
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) })
    const listening = new Hyper()
      .use(webhookEvents({ path: "/hooks", secret: SECRET, on: {} }))
      .listen(0)
    try {
      for (const port of [
        server.port,
        (listening as unknown as { server?: { port: number } }).server?.port,
      ]) {
        if (port === undefined) continue
        const good = signed({ type: "x" })
        const res = await fetch(`http://localhost:${port}/hooks`, {
          method: "POST",
          headers: good.headers,
          body: await good.text(),
        })
        expect(res.status).toBe(200)
      }
    } finally {
      await server.stop(true)
      await (listening as unknown as { stop?: () => Promise<void> }).stop?.()
    }
  })
})
