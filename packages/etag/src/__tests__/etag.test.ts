import { describe, expect, test } from "bun:test"
import { Hyper, middlewareTag, ok } from "@hyper/core"
import { etag, matchesIfNoneMatch } from "../index.ts"

describe("@hyper/etag", () => {
  test("computes weak ETag and responds 304 on matching If-None-Match", async () => {
    const app = new Hyper().use(etag()).get("/data", () => ok({ items: [1, 2, 3] }))

    const first = await app.fetch(new Request("http://local/data"))
    expect(first.status).toBe(200)
    const tag = first.headers.get("etag")
    expect(tag).toMatch(/^W\/"[0-9a-f]+"$/)

    const second = await app.fetch(
      new Request("http://local/data", { headers: { "if-none-match": tag! } }),
    )
    expect(second.status).toBe(304)
    expect(second.headers.get("etag")).toBe(tag)
    expect(await second.text()).toBe("")
  })

  test("supports strong ETags and skips non-GET/HEAD and Cache-Control: no-store", async () => {
    const app = new Hyper()
      .use(etag({ weak: false }))
      .get("/strong", () => ok({ ok: true }))
      .get(
        "/nostore",
        () =>
          new Response("secret", {
            headers: { "cache-control": "no-store" },
          }),
      )
      .post("/write", () => ok({ wrote: true }))

    const strong = await app.fetch(new Request("http://local/strong"))
    expect(strong.headers.get("etag")).toMatch(/^"[0-9a-f]+"$/)

    const noStore = await app.fetch(new Request("http://local/nostore"))
    expect(noStore.headers.get("etag")).toBeNull()

    const post = await app.fetch(new Request("http://local/write", { method: "POST" }))
    expect(post.headers.get("etag")).toBeNull()
  })

  test("honors handler-provided ETag without overwriting it", async () => {
    const app = new Hyper()
      .use(etag())
      .get("/custom", () => new Response("hi", { headers: { etag: '"v42"' } }))

    const res = await app.fetch(
      new Request("http://local/custom", { headers: { "if-none-match": '"v1", "v42"' } }),
    )
    expect(res.status).toBe(304)
    expect(res.headers.get("etag")).toBe('"v42"')
  })

  test("matchesIfNoneMatch handles wildcard and weak/strong equivalence", () => {
    expect(matchesIfNoneMatch("*", '"abc"')).toBe(true)
    expect(matchesIfNoneMatch('W/"abc"', '"abc"')).toBe(true)
    expect(matchesIfNoneMatch('"x", W/"abc", "y"', 'W/"abc"')).toBe(true)
    expect(matchesIfNoneMatch('"other"', '"abc"')).toBe(false)
  })

  test("enforces maxBytes cap, omits body for HEAD below minBytes, and tags middleware", async () => {
    const app = new Hyper()
      .use(etag({ minBytes: 10, maxBytes: 32 }))
      .get("/small", () => new Response("tiny"))
      .head("/small", () => new Response("tiny"))
      .get("/big", () => new Response("x".repeat(64)))

    const headSmall = await app.fetch(new Request("http://local/small", { method: "HEAD" }))
    expect(headSmall.status).toBe(200)
    expect(headSmall.headers.get("etag")).toBeNull()
    expect(await headSmall.text()).toBe("")

    const big = await app.fetch(new Request("http://local/big"))
    expect(big.status).toBe(200)
    expect(big.headers.get("etag")).toBeNull()
    expect(await big.text()).toBe("x".repeat(64))

    expect(middlewareTag(etag())).toBe("@hyper/etag")
  })
})
