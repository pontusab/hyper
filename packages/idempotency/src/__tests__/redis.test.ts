import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { type TestRedis, hasRedis, startRedis } from "../../../../tools/test-redis.ts"
import { redisIdempotency } from "../redis.ts"

let redis: TestRedis
describe.skipIf(!hasRedis)("@hyper/idempotency/redis", () => {
  beforeAll(async () => {
    redis = await startRedis()
  })
  afterAll(() => redis?.stop())
  const store = () => redisIdempotency({ client: redis.connect(), prefix: redis.prefix })

  const value = { status: 201, headers: { a: "b" }, body: "ok", createdAt: 1, fingerprint: "f" }

  test("a response stored on one server is replayed by another, until it expires", async () => {
    const [a, b] = [store(), store()]
    await a.set("k", value, 150)
    expect(await b.get("k")).toEqual(value)
    await Bun.sleep(250)
    expect(await b.get("k")).toBeUndefined()
  })

  test("only one server gets the lock", async () => {
    const [a, b] = [store(), store()]
    const got = await Promise.all([a.lock("l", 60_000), b.lock("l", 60_000)])
    expect(got.filter(Boolean)).toHaveLength(1)
    const [winner, loser] = got[0] ? [a, b] : [b, a]
    await loser.unlock("l")
    expect(await loser.lock("l", 60_000)).toBe(false)
    await winner.unlock("l")
    expect(await loser.lock("l", 60_000)).toBe(true)
  })

  test("a request that outlived its lock doesn't release the next one", async () => {
    const [a, b] = [store(), store()]
    expect(await a.lock("slow", 50)).toBe(true)
    await Bun.sleep(150)
    expect(await b.lock("slow", 60_000)).toBe(true)
    await a.unlock("slow")
    expect(await a.lock("slow", 60_000)).toBe(false)
  })
})
