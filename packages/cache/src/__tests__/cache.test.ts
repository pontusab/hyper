import { describe, expect, spyOn, test } from "bun:test"
import { Hyper, app, middlewareTag, route } from "@hyper/core"
import { cache } from "../index.ts"

describe("@hyper/cache", () => {
  test("caches GET responses and serves 304 on matching etag", async () => {
    let calls = 0
    const r = route
      .get("/hi")
      .use(cache({ maxAge: 60 }))
      .handle(() => {
        calls += 1
        return new Response(JSON.stringify({ n: calls }), {
          headers: { "content-type": "application/json" },
        })
      })
    const a = app({ routes: [r] })
    const r1 = await a.fetch(new Request("http://local/hi"))
    expect(calls).toBe(1)
    const etag = r1.headers.get("etag")
    expect(etag).toBeTruthy()
    expect(r1.headers.get("x-cache")).toBe("miss")

    const r2 = await a.fetch(new Request("http://local/hi"))
    expect(calls).toBe(1)
    expect(r2.headers.get("x-cache")).toBe("fresh")

    const r3 = await a.fetch(
      new Request("http://local/hi", { headers: { "if-none-match": etag! } }),
    )
    expect(r3.status).toBe(304)
  })

  test("does not cache POST", async () => {
    let calls = 0
    const r = route
      .post("/w")
      .use(cache({ maxAge: 60 }))
      .handle(() => {
        calls += 1
        return new Response("ok")
      })
    const a = app({ routes: [r] })
    await a.fetch(new Request("http://local/w", { method: "POST" }))
    await a.fetch(new Request("http://local/w", { method: "POST" }))
    expect(calls).toBe(2)
  })
})

describe("@hyper/cache never shares private responses", () => {
  const setup = (
    config: Partial<Parameters<typeof cache>[0]>,
    handler: (req: Request, calls: number) => Response | Promise<Response>,
  ) => {
    let calls = 0
    const a = new Hyper()
      .use(cache({ maxAge: 60, ...config }))
      .get("/", ({ req }) => handler(req, ++calls))
      .build()
    const get = async (headers: Record<string, string> = {}) => {
      const res = await a.fetch(new Request("http://local/", { headers }))
      return { status: res.status, body: await res.text(), headers: res.headers }
    }
    return { get, calls: () => calls }
  }
  const whoami = (req: Request) => new Response(req.headers.get("authorization") ?? "anonymous")

  test("requests with credentials skip the cache by default", async () => {
    const { get } = setup({}, whoami)
    expect((await get({ authorization: "alice" })).body).toBe("alice")
    expect((await get({ authorization: "bob" })).body).toBe("bob")
    expect((await get()).body).toBe("anonymous")
  })

  test("a key separates callers and keeps CDNs out", async () => {
    const { get, calls } = setup({ key: ({ req }) => req.headers.get("authorization") }, whoami)
    await get({ authorization: "alice" })
    const again = await get({ authorization: "alice" })
    expect(again.body).toBe("alice")
    expect(again.headers.get("cache-control")).toStartWith("private")
    expect(calls()).toBe(1)
    expect((await get({ authorization: "bob" })).body).toBe("bob")
  })

  test("errors, cookies, private and varying responses pass through unstored", async () => {
    const responses: ResponseInit[] = [
      { status: 401 },
      { status: 500 },
      { headers: { "set-cookie": "sid=1" } },
      { headers: { "cache-control": "private" } },
      { headers: { "cache-control": "no-store" } },
      { headers: { vary: "accept-language" } },
    ]
    for (const init of responses) {
      const { get, calls } = setup({}, (_req, n) => new Response(String(n), init))
      const first = await get()
      expect(first.headers.get("cache-control") ?? "").not.toContain("public")
      expect((await get()).body).toBe("2")
      expect(calls()).toBe(2)
    }
  })

  test("concurrent callers don't receive a response that can't be shared", async () => {
    const { get } = setup({}, async (_req, n) => {
      await Bun.sleep(5)
      return new Response(String(n), { headers: { "set-cookie": `sid=${n}` } })
    })
    const all = await Promise.all([get(), get(), get()])
    expect(new Set(all.map((r) => r.headers.get("set-cookie"))).size).toBe(3)
  })

  test("a throwing handler gives a 500, not an unhandled rejection", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const { get } = setup({}, () => {
      throw new Error("db down")
    })
    expect((await Promise.all([get(), get()])).map((r) => r.status)).toEqual([500, 500])
    await Bun.sleep(1)
    logged.mockRestore()
  })

  test("Range requests skip the cache and never poison cached full responses", async () => {
    const { get, calls } = setup({}, (req) => {
      if (req.headers.get("range") === "bytes=0-2") {
        return new Response("012", {
          status: 206,
          headers: { "content-range": "bytes 0-2/10" },
        })
      }
      return new Response("0123456789", { status: 200 })
    })

    // Cold cache: a Range request must not store its 206 for other callers.
    const partial1 = await get({ range: "bytes=0-2" })
    expect(partial1.status).toBe(206)
    expect(partial1.body).toBe("012")

    const full1 = await get()
    expect(full1.status).toBe(200)
    expect(full1.body).toBe("0123456789")

    // Warm cache: a Range request must bypass the cached 200 and still receive 206.
    const partial2 = await get({ range: "bytes=0-2" })
    expect(partial2.status).toBe(206)
    expect(partial2.body).toBe("012")

    // Subsequent full request still hits the cached 200.
    const full2 = await get()
    expect(full2.status).toBe(200)
    expect(full2.body).toBe("0123456789")
    expect(calls()).toBe(3)
  })

  test("does not cache responses with content-encoding even without Vary header", async () => {
    const { get, calls } = setup(
      {},
      (_req, n) => new Response(`encoded-${n}`, { headers: { "content-encoding": "gzip" } }),
    )
    expect((await get()).body).toBe("encoded-1")
    expect((await get()).body).toBe("encoded-2")
    expect(calls()).toBe(2)
  })

  test("enforces maxEntryBytes and tags middleware", async () => {
    const { get, calls } = setup(
      { maxEntryBytes: 16 },
      (_req, n) => new Response(`${n}:${"x".repeat(32)}`),
    )
    const r1 = await get()
    const r2 = await get()
    expect(r1.body.startsWith("1:")).toBe(true)
    expect(r2.body.startsWith("2:")).toBe(true)
    expect(calls()).toBe(2)
    expect(middlewareTag(cache({ maxAge: 60 }))).toBe("@hyper/cache")
  })

  test("does not cache responses when handler sets cookies() or Cache-Control: private/no-store via responseHeaders", async () => {
    let cookieCalls = 0
    let privateCalls = 0
    let publicCalls = 0
    const app = new Hyper()
      .get("/with-cookie", { use: [cache({ maxAge: 60 })] }, ({ cookies }) => {
        cookieCalls += 1
        cookies().set("sid", `session-${cookieCalls}`, { httpOnly: true })
        return { n: cookieCalls }
      })
      .get("/with-private", { use: [cache({ maxAge: 60 })] }, ({ responseHeaders }) => {
        privateCalls += 1
        responseHeaders.set("cache-control", "private, no-store")
        return { n: privateCalls }
      })
      .get("/with-custom-header", { use: [cache({ maxAge: 60 })] }, ({ responseHeaders }) => {
        publicCalls += 1
        responseHeaders.set("x-custom", "v1")
        return { n: publicCalls }
      })

    const c1 = await app.fetch(new Request("http://local/with-cookie"))
    const c2 = await app.fetch(new Request("http://local/with-cookie"))
    expect(await c1.json()).toEqual({ n: 1 })
    expect(await c2.json()).toEqual({ n: 2 })
    expect(c1.headers.getSetCookie()).toHaveLength(1)
    expect(c2.headers.getSetCookie()).toHaveLength(1)
    expect(cookieCalls).toBe(2)

    const p1 = await app.fetch(new Request("http://local/with-private"))
    const p2 = await app.fetch(new Request("http://local/with-private"))
    expect(await p1.json()).toEqual({ n: 1 })
    expect(await p2.json()).toEqual({ n: 2 })
    expect(privateCalls).toBe(2)

    // Shareable custom responseHeaders are still cached and returned on cache hits without duplication.
    const h1 = await app.fetch(new Request("http://local/with-custom-header"))
    const h2 = await app.fetch(new Request("http://local/with-custom-header"))
    expect(await h1.json()).toEqual({ n: 1 })
    expect(await h2.json()).toEqual({ n: 1 })
    expect(h1.headers.get("x-custom")).toBe("v1")
    expect(h2.headers.get("x-custom")).toBe("v1")
    expect(publicCalls).toBe(1)
  })
})
