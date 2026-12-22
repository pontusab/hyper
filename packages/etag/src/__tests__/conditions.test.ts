import { describe, expect, test } from "bun:test"
import { Hyper, sse } from "@hyper/core"
import { type ETagConfig, etag, matchesIfNoneMatch } from "../index.ts"

const send = (make: () => Response, config: ETagConfig = {}, init: RequestInit = {}) =>
  new Hyper().use(etag(config)).get("/", make).fetch(new Request("http://local/", init))

describe("etag()", () => {
  test.each([201, 206, 302, 404, 500])("leaves a %d alone", async (status) => {
    const res = await send(() => new Response("part", { status }))
    expect(res.status).toBe(status)
    expect(res.headers.get("etag")).toBeNull()
  })

  test("the tag follows the content", async () => {
    const tag = async (body: string) => (await send(() => new Response(body))).headers.get("etag")
    expect(await tag("a")).toBe(await tag("a"))
    expect(await tag("a")).not.toBe(await tag("b"))
  })

  test("HEAD gets the tag GET would, without a body", async () => {
    const make = () => new Response("hello")
    const head = await send(make, {}, { method: "HEAD" })
    expect(head.headers.get("etag")).toBe((await send(make)).headers.get("etag"))
    expect(await head.text()).toBe("")
  })

  test("a 304 keeps the caching headers and drops the ones about the body", async () => {
    const res = await send(
      () =>
        new Response("x", {
          headers: { "cache-control": "max-age=5", vary: "Accept", "content-type": "text/x" },
        }),
      {},
      { headers: { "if-none-match": "*" } },
    )
    expect(res.status).toBe(304)
    expect(res.headers.get("cache-control")).toBe("max-age=5")
    expect(res.headers.get("vary")).toBe("Accept")
    expect(res.headers.get("content-type")).toBeNull()
  })

  test("never waits for an event stream to end", async () => {
    const res = await send(() =>
      sse(
        (async function* () {
          yield { data: "1" }
          await new Promise(() => {})
        })(),
      ),
    )
    expect(res.headers.get("etag")).toBeNull()
    const reader = res.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 1\n\n")
  })

  test("minBytes skips small bodies but still sends them", async () => {
    const res = await send(() => new Response("tiny"), { minBytes: 100 })
    expect(res.headers.get("etag")).toBeNull()
    expect(await res.text()).toBe("tiny")
  })

  test("a tag only matches as a whole", () => {
    expect(matchesIfNoneMatch('"abcd"', '"abc"')).toBe(false)
    expect(matchesIfNoneMatch("abc", '"abc"')).toBe(false)
    expect(matchesIfNoneMatch("", '"abc"')).toBe(false)
    expect(matchesIfNoneMatch(' "x" ,W/"abc" ', '"abc"')).toBe(true)
  })
})

test("a 304 keeps every cookie", async () => {
  const app = new Hyper().use(etag()).get("/", () => {
    const res = new Response("hi")
    res.headers.append("set-cookie", "sid=new; HttpOnly")
    res.headers.append("set-cookie", "theme=dark")
    return res
  })
  const first = await app.fetch(new Request("http://x/"))
  const headers = { "if-none-match": first.headers.get("etag")! }
  const again = await app.fetch(new Request("http://x/", { headers }))
  expect(again.status).toBe(304)
  expect(again.headers.getSetCookie()).toEqual(["sid=new; HttpOnly", "theme=dark"])
})
