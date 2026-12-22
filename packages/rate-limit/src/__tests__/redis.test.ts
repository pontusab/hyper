import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { type TestRedis, hasRedis, startRedis } from "../../../../tools/test-redis.ts"
import { redisRateLimit } from "../redis.ts"

let redis: TestRedis
describe.skipIf(!hasRedis)("@hyper/rate-limit/redis", () => {
  beforeAll(async () => {
    redis = await startRedis()
  })
  afterAll(() => redis?.stop())
  const store = () => redisRateLimit({ client: redis.connect(), prefix: redis.prefix })

  test("two servers share one limit, even when requests arrive together", async () => {
    const [a, b] = [store(), store()]
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).take("shared", 10, 60_000)),
    )
    expect(results.filter((r) => r.allowed)).toHaveLength(10)
    expect(Math.min(...results.map((r) => r.remaining))).toBe(0)
  })

  test("reports the time left and starts over after the window", async () => {
    const s = store()
    const first = await s.take("window", 1, 200)
    expect(first).toMatchObject({ allowed: true, remaining: 0 })
    expect(first.resetMs).toBeGreaterThan(0)
    expect(first.resetMs).toBeLessThanOrEqual(200)
    expect((await s.take("window", 1, 200)).allowed).toBe(false)
    await Bun.sleep(300)
    expect((await s.take("window", 1, 200)).allowed).toBe(true)
  })
})
