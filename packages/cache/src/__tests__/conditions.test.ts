import { describe, expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { type CacheConfig, cache } from "../index.ts"

function setup(
  make: (req: Request) => Response | Promise<Response>,
  config: Partial<CacheConfig> = {},
) {
  const seen = { calls: 0 }
  const app = new Hyper().use(cache({ maxAge: 60, ...config })).get("/", ({ req }) => {
    seen.calls++
    return make(req)
  })
  const get = (headers: HeadersInit = {}, path = "/") =>
    app.fetch(new Request(`http://local${path}`, { headers }))
  return { seen, get }
}

describe("cache()", () => {
  test("a partial response isn't given to the next caller", async () => {
    const { seen, get } = setup((req) =>
      req.headers.has("range")
        ? new Response("he", { status: 206, headers: { "content-range": "bytes 0-1/5" } })
        : new Response("hello"),
    )
    expect((await get({ range: "bytes=0-1" })).status).toBe(206)
    const full = await get()
    expect(full.status).toBe(200)
    expect(await full.text()).toBe("hello")
    expect(seen.calls).toBe(2)
  })

  test("If-None-Match can be a list or a wildcard", async () => {
    const { get } = setup(() => new Response("hello"))
    const etag = (await get()).headers.get("etag")!
    for (const header of [etag, `"x", ${etag}`, etag.slice(2), "*"]) {
      const res = await get({ "if-none-match": header })
      expect(res.status, header).toBe(304)
      expect(res.headers.get("cache-control")).toBe("public, max-age=60")
    }
    expect((await get({ "if-none-match": '"x"' })).status).toBe(200)
  })

  test("stale entries are served while one refresh runs, and dead ones aren't", async () => {
    let version = 0
    const { seen, get } = setup(
      async () => {
        await Bun.sleep(5)
        return new Response(String(++version))
      },
      { maxAge: 0.03, staleWhileRevalidate: 0.06 },
    )
    const read = async () => {
      const res = await get()
      return [res.headers.get("x-cache"), await res.text()]
    }
    expect(await read()).toEqual(["miss", "1"])
    expect(await read()).toEqual(["fresh", "1"])
    await Bun.sleep(40)
    expect(await Promise.all([read(), read()])).toEqual([
      ["stale", "1"],
      ["stale", "1"],
    ])
    await Bun.sleep(15)
    expect(await read()).toEqual(["fresh", "2"])
    expect(seen.calls).toBe(2)
    await Bun.sleep(120)
    expect(await read()).toEqual(["miss", "3"])
  })

  test("a failed refresh keeps the stale copy", async () => {
    let fail = false
    const { get } = setup(
      () => (fail ? new Response("down", { status: 503 }) : new Response("good")),
      { maxAge: 0.01, staleWhileRevalidate: 60 },
    )
    await get()
    fail = true
    await Bun.sleep(20)
    for (let i = 0; i < 2; i++) {
      expect(await (await get()).text()).toBe("good")
      await Bun.sleep(2)
    }
  })

  test("the query string is part of the key", async () => {
    const { get } = setup((req) => new Response(new URL(req.url).search))
    expect(await (await get({}, "/?a=1")).text()).toBe("?a=1")
    expect(await (await get({}, "/?a=2")).text()).toBe("?a=2")
  })
})
