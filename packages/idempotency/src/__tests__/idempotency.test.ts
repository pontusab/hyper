import { describe, expect, test } from "bun:test"
import { Hyper, app, middlewareTag, route, setClientIp } from "@hyper/core"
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
    const req = () => {
      const request = new Request("http://local/pay", {
        method: "POST",
        headers: { "idempotency-key": "abc", "content-type": "application/json" },
        body: JSON.stringify({ amount: 10 }),
      })
      setClientIp(request, "198.51.100.1")
      return request
    }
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
    const req1 = new Request("http://local/pay", {
      method: "POST",
      headers: { "idempotency-key": "a" },
      body: "{}",
    })
    setClientIp(req1, "198.51.100.1")
    const r1 = await a.fetch(req1)
    const req2 = new Request("http://local/pay", {
      method: "POST",
      headers: { "idempotency-key": "b" },
      body: "{}",
    })
    setClientIp(req2, "198.51.100.1")
    const r2 = await a.fetch(req2)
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
    const post = (
      path: string,
      opts: {
        auth?: string
        body?: unknown
        ip?: string | null
        headers?: Record<string, string>
      } = {},
    ) => {
      const req = new Request(`http://local${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "k1",
          ...(opts.auth && { authorization: opts.auth }),
          ...opts.headers,
        },
        body: JSON.stringify(opts.body ?? {}),
      })
      if (opts.ip !== null) setClientIp(req, opts.ip ?? "198.51.100.10")
      return a.fetch(req)
    }
    return { post, calls: () => calls }
  }

  test("by caller", async () => {
    const { post } = setup()
    await post("/orders/1", { auth: "alice" })
    const bob = await post("/orders/1", { auth: "bob" })
    expect(bob.headers.get("idempotent-replayed")).toBeNull()
    expect(await bob.json()).toEqual({ id: "1", owner: "bob" })
  })

  test("by client IP when unauthenticated", async () => {
    const { post, calls } = setup()
    await post("/orders/1", { ip: "203.0.113.1" })
    const other = await post("/orders/1", { ip: "203.0.113.2" })
    expect(other.headers.get("idempotent-replayed")).toBeNull()
    expect(calls()).toBe(2)
  })

  test("does not share an anonymous bucket when both auth and IP are unknown", async () => {
    const { post, calls } = setup()
    const r1 = await post("/orders/1", { ip: null })
    const r2 = await post("/orders/1", { ip: null })
    expect(r1.headers.get("idempotent-replayed")).toBeNull()
    expect(r2.headers.get("idempotent-replayed")).toBeNull()
    expect(calls()).toBe(2)
  })

  test("skips Range requests and does not cache 206 Partial Content", async () => {
    let calls = 0
    const a = new Hyper()
      .use(idempotency())
      .post("/partial", ({ req }) => {
        calls++
        return new Response(`chunk-${calls}`, { status: req.headers.has("x-partial") ? 206 : 200 })
      })
      .build()
    const send = (extra: Record<string, string>) => {
      const req = new Request("http://local/partial", {
        method: "POST",
        headers: { "idempotency-key": "range-key", ...extra },
      })
      setClientIp(req, "198.51.100.5")
      return a.fetch(req)
    }
    const range1 = await send({ range: "bytes=0-3" })
    const range2 = await send({ range: "bytes=0-3" })
    expect(await range1.text()).toBe("chunk-1")
    expect(await range2.text()).toBe("chunk-2")

    const partial1 = await send({ "x-partial": "1" })
    const partial2 = await send({ "x-partial": "1" })
    expect(partial1.status).toBe(206)
    expect(partial2.status).toBe(206)
    expect(partial2.headers.get("idempotent-replayed")).toBeNull()
    expect(calls).toBe(4)
  })

  test("response cannot smuggle x-hyper-body-encoding to corrupt replay", async () => {
    const a = new Hyper()
      .use(idempotency())
      .post("/smuggle", () => {
        return new Response("hello plain text", {
          headers: { "x-hyper-body-encoding": "base64", "content-type": "text/plain" },
        })
      })
      .build()
    const send = () => {
      const req = new Request("http://local/smuggle", {
        method: "POST",
        headers: { "idempotency-key": "smuggle-1" },
      })
      setClientIp(req, "198.51.100.6")
      return a.fetch(req)
    }
    const first = await send()
    const replay = await send()
    expect(await first.text()).toBe("hello plain text")
    expect(replay.headers.get("idempotent-replayed")).toBe("true")
    expect(await replay.text()).toBe("hello plain text")
  })

  test("maxEntryBytes skips caching oversized responses without failing", async () => {
    let calls = 0
    const a = new Hyper()
      .use(idempotency({ maxEntryBytes: 16 }))
      .post("/big", () => {
        calls++
        return new Response("x".repeat(64))
      })
      .build()
    const send = () => {
      const req = new Request("http://local/big", {
        method: "POST",
        headers: { "idempotency-key": "big-1" },
      })
      setClientIp(req, "198.51.100.7")
      return a.fetch(req)
    }
    const r1 = await send()
    const r2 = await send()
    expect(await r1.text()).toBe("x".repeat(64))
    expect(r2.headers.get("idempotent-replayed")).toBeNull()
    expect(calls).toBe(2)
  })

  test("unlock failure in finally logs instead of masking handler response", async () => {
    const base = memoryStore()
    const origError = console.error
    const logged: unknown[] = []
    console.error = (...args) => void logged.push(...args)
    try {
      const a = new Hyper()
        .use(
          idempotency({
            store: {
              ...base,
              unlock() {
                throw new Error("redis unlock boom")
              },
            },
          }),
        )
        .post("/ok", () => ({ ok: true }))
        .build()
      const req = new Request("http://local/ok", {
        method: "POST",
        headers: { "idempotency-key": "u1" },
      })
      setClientIp(req, "198.51.100.8")
      const res = await a.fetch(req)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true })
      expect(logged.map(String).join(" ")).toContain("releasing a lock failed")
    } finally {
      console.error = origError
    }
  })

  test("tags returned middleware", () => {
    expect(middlewareTag(idempotency())).toBe("@hyper/idempotency")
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
