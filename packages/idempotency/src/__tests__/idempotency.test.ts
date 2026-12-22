import { describe, expect, test } from "bun:test"
import { Hyper, app, route } from "@hyper/core"
import { idempotency, memoryStore } from "../index.ts"

describe("@hyper/idempotency", () => {
  let calls = 0
  const r = route
    .post("/pay")
    .use(idempotency({ ttlMs: 60_000 }))
    .handle(async () => {
      calls += 1
      return new Response(JSON.stringify({ id: calls }), {
        headers: { "content-type": "application/json" },
      })
    })
  const a = app({ routes: [r] })

  test("replays the same response for the same key", async () => {
    calls = 0
    const req = () =>
      new Request("http://local/pay", {
        method: "POST",
        headers: { "idempotency-key": "abc", "content-type": "application/json" },
        body: JSON.stringify({ amount: 10 }),
      })
    const r1 = await a.fetch(req())
    const r2 = await a.fetch(req())
    const b1 = (await r1.json()) as { id: number }
    const b2 = (await r2.json()) as { id: number }
    expect(b1.id).toBe(1)
    expect(b2.id).toBe(1)
    expect(calls).toBe(1)
    expect(r2.headers.get("idempotent-replayed")).toBe("true")
  })

  test("different key -> fresh response", async () => {
    calls = 0
    const r1 = await a.fetch(
      new Request("http://local/pay", {
        method: "POST",
        headers: { "idempotency-key": "a" },
        body: "{}",
      }),
    )
    const r2 = await a.fetch(
      new Request("http://local/pay", {
        method: "POST",
        headers: { "idempotency-key": "b" },
        body: "{}",
      }),
    )
    expect(((await r1.json()) as { id: number }).id).toBe(1)
    expect(((await r2.json()) as { id: number }).id).toBe(2)
  })
})

describe("@hyper/idempotency keeps keys apart", () => {
  const setup = () => {
    let calls = 0
    const a = new Hyper()
      .use(idempotency())
      .post("/orders/:id", async ({ params, req }) => {
        calls++
        await Bun.sleep(2)
        const owner = req.headers.get("authorization")
        return Response.json({ id: params.id, owner }, { headers: { "set-cookie": "sid=secret" } })
      })
      .build()
    const post = (path: string, opts: { auth?: string; body?: unknown } = {}) =>
      a.fetch(
        new Request(`http://local${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "k1",
            ...(opts.auth && { authorization: opts.auth }),
          },
          body: JSON.stringify(opts.body ?? {}),
        }),
      )
    return { post, calls: () => calls }
  }

  test("by caller", async () => {
    const { post } = setup()
    await post("/orders/1", { auth: "alice" })
    const bob = await post("/orders/1", { auth: "bob" })
    expect(bob.headers.get("idempotent-replayed")).toBeNull()
    expect(await bob.json()).toEqual({ id: "1", owner: "bob" })
  })

  test("by URL, not route pattern", async () => {
    const { post } = setup()
    await post("/orders/1")
    expect(((await (await post("/orders/2")).json()) as { id: string }).id).toBe("2")
  })

  test("and refuses a key reused with another body", async () => {
    const { post, calls } = setup()
    await post("/orders/1", { body: { amount: 1 } })
    expect((await post("/orders/1", { body: { amount: 2 } })).status).toBe(422)
    const replay = await post("/orders/1", { body: { amount: 1 } })
    expect(replay.headers.get("idempotent-replayed")).toBe("true")
    expect(replay.headers.get("set-cookie")).toBeNull()
    expect(calls()).toBe(1)
  })

  test("and runs the handler once for simultaneous retries", async () => {
    const { post, calls } = setup()
    const all = await Promise.all([post("/orders/1"), post("/orders/1"), post("/orders/1")])
    expect(calls()).toBe(1)
    expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409])
  })

  test("memoryStore caps cached entries with maxEntries", async () => {
    const store = memoryStore({ maxEntries: 2 })
    const entry = { status: 200, headers: {}, body: "ok", createdAt: Date.now() }
    await store.set("k1", entry, 60_000)
    await store.set("k2", entry, 60_000)
    await store.set("k3", entry, 60_000)
    expect(await store.get("k1")).toBeUndefined()
    expect(await store.get("k2")).toBeDefined()
    expect(await store.get("k3")).toBeDefined()
  })
})
