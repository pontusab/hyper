import { describe, expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { type ApiKeyConfig, apiKey } from "../index.ts"

async function send(config: ApiKeyConfig, headers: Record<string, string> = {}, path = "/") {
  let reached = false
  const res = await new Hyper()
    .use(apiKey(config))
    .get("/", ({ ctx }) => {
      reached = true
      return { key: ctx.apiKey }
    })
    .fetch(new Request(`http://local${path}`, { headers }))
  return { status: res.status, reached, body: (await res.json()) as Record<string, any> }
}

describe("where the key comes from", () => {
  test("the query string only counts when asked for", async () => {
    expect((await send({ keys: ["k"] }, {}, "/?api_key=k")).status).toBe(401)
    expect((await send({ keys: ["k"], queryParam: "api_key" }, {}, "/?api_key=k")).status).toBe(200)
  })

  test("Bearer can be turned off, and custom headers replace x-api-key", async () => {
    expect((await send({ keys: ["k"], bearer: false }, { authorization: "Bearer k" })).status).toBe(
      401,
    )
    const custom = { keys: ["k"], headers: ["X-Token"] }
    expect((await send(custom, { "x-token": "k" })).status).toBe(200)
    expect((await send(custom, { "x-api-key": "k" })).status).toBe(401)
    expect(
      (await send({ keys: ["k"] }, { authorization: "Basic k", "x-api-key": "k" })).status,
    ).toBe(200)
  })

  test.each(["", "K", "k ey", "__proto__", "constructor", "0"])("refuses %p", async (key) => {
    const out = await send({ keys: { k: { id: "1" } } }, { "x-api-key": key })
    expect(out).toMatchObject({ status: 401, reached: false })
  })
})

describe("scopes", () => {
  test("all of them are needed, and a key without any has none", async () => {
    const config = (scopes?: string[]) => ({
      keys: { k: { id: "1", ...(scopes && { scopes }) } },
      scopes: ["read", "write"],
    })
    const headers = { "x-api-key": "k" }
    expect((await send(config(), headers)).status).toBe(403)
    expect((await send(config(["read"]), headers)).status).toBe(403)
    expect((await send(config(["write", "read"]), headers)).status).toBe(200)
    expect((await send({ verify: () => true, scopes: ["read"] }, headers)).status).toBe(403)
  })
})

describe("verify()", () => {
  test("a crash is a 500, never a pass, and isn't cached", async () => {
    let calls = 0
    const app = new Hyper()
      .use(
        apiKey({
          cacheTtlMs: 1000,
          verify: async () => {
            if (++calls === 1) throw new Error("db down")
            return { id: "1" }
          },
        }),
      )
      .get("/", () => ({}))
    const get = () => app.fetch(new Request("http://local/", { headers: { "x-api-key": "k" } }))
    expect((await get()).status).toBe(500)
    expect((await get()).status).toBe(200)
  })

  test("the cache expires, keeps keys apart, and stays within its limit", async () => {
    const calls: string[] = []
    const app = new Hyper()
      .use(
        apiKey({
          cacheTtlMs: 20,
          cacheMaxEntries: 2,
          verify: (key) => {
            calls.push(key)
            return key === "bad" ? null : { id: key }
          },
        }),
      )
      .get("/", ({ ctx }) => ({ id: ctx.apiKey!.id }))
    const get = async (key: string) => {
      const res = await app.fetch(new Request("http://local/", { headers: { "x-api-key": key } }))
      return res.status === 200 ? ((await res.json()) as { id: string }).id : res.status
    }
    expect([await get("a"), await get("bad"), await get("a"), await get("bad")]).toEqual([
      "a",
      401,
      "a",
      401,
    ])
    expect(calls).toEqual(["a", "bad"])
    await get("c")
    await get("a")
    expect(calls).toEqual(["a", "bad", "c", "a"])
    await Bun.sleep(30)
    await get("a")
    expect(calls).toHaveLength(5)
  })
})
