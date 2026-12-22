import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { type TestRedis, hasRedis, startRedis } from "../../../../tools/test-redis.ts"
import { Hyper } from "@hyper/core"
import { cache } from "../index.ts"
import { redisCache } from "../redis.ts"

let redis: TestRedis
describe.skipIf(!hasRedis)("@hyper/cache/redis", () => {
  beforeAll(async () => {
    redis = await startRedis()
  })
  afterAll(() => redis?.stop())
  const store = () => redisCache({ client: redis.connect(), prefix: redis.prefix })

  test("a response cached on one server is served by another, byte for byte", async () => {
    let calls = 0
    const bytes = new Uint8Array([0, 255, 128, 10, 13, 200])
    const server = () =>
      new Hyper().use(cache({ maxAge: 60, store: store() })).get("/image", () => {
        calls++
        return new Response(bytes, { headers: { "content-type": "image/png" } })
      })
    const [a, b] = [server(), server()]
    await a.fetch(new Request("http://x/image"))
    const res = await b.fetch(new Request("http://x/image"))
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
    expect(res.headers.get("content-type")).toBe("image/png")
    expect(calls).toBe(1)
  })

  test("Redis drops an entry once it's too old to serve", async () => {
    const client = redis.connect()
    const prefix = `${redis.prefix}ttl:`
    const app = new Hyper()
      .use(cache({ maxAge: 5, staleWhileRevalidate: 5, store: redisCache({ client, prefix }) }))
      .get("/", () => "hi")
    await app.fetch(new Request("http://x/"))
    const [, keys] = (await client.send("SCAN", ["0", "MATCH", `${prefix}*`, "COUNT", "1000"])) as [
      string,
      string[],
    ]
    expect(keys).toHaveLength(1)
    const ttl = Number(await client.send("PTTL", [keys[0]!]))
    expect(ttl).toBeGreaterThan(5_000)
    expect(ttl).toBeLessThanOrEqual(10_000)
  })
})
