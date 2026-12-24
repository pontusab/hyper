import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Hyper, setClientIp } from "@hyper/core"
import { type TestRedis, hasRedis, startRedis } from "../../../../tools/test-redis.ts"
import { type IdempotencyStore, idempotency, memoryStore } from "../index.ts"
import { redisIdempotency } from "../redis.ts"
import { sqliteIdempotency } from "../sqlite.ts"

let redis: TestRedis | undefined
beforeAll(async () => {
  if (hasRedis) redis = await startRedis()
})
afterAll(() => redis?.stop())

const stores: [string, () => IdempotencyStore][] = [
  ["memory", memoryStore],
  ["sqlite", () => sqliteIdempotency({ path: ":memory:" })],
  ["redis", () => redisIdempotency({ client: redis!.connect(), prefix: redis!.prefix })],
]

describe("a handler slower than lockMs", () => {
  for (const [name, make] of stores) {
    test.skipIf(name === "redis" && !hasRedis)(`runs once with the ${name} store`, async () => {
      let charges = 0
      const app = new Hyper({ security: { requestTimeoutMs: 50 } })
        .use(idempotency({ store: make(), lockMs: 200 }))
        .post("/pay", async () => {
          await Bun.sleep(600)
          return { charge: ++charges }
        })
      const pay = async () => {
        const headers = { "idempotency-key": "order-1" }
        const req = new Request("http://x/pay", { method: "POST", headers })
        setClientIp(req, "198.51.100.30")
        const res = await app.fetch(req)
        return [res.status, await res.json()] as const
      }
      expect((await pay())[0]).toBe(504)
      await Bun.sleep(350) // longer than the lock, and the handler is still running
      expect((await pay())[0]).toBe(409)
      await Bun.sleep(400)
      expect(await pay()).toEqual([200, { charge: 1 }])
      expect(charges).toBe(1)
    })
  }

  test("renewing stops with the request, and doesn't bring back a released lock", async () => {
    let renewals = 0
    const store = memoryStore()
    const counting: IdempotencyStore = {
      ...store,
      renew(key, ttlMs) {
        renewals++
        return store.renew!(key, ttlMs)
      },
    }
    const app = new Hyper()
      .use(idempotency({ store: counting, lockMs: 20 }))
      .post("/", async () => {
        await Bun.sleep(60)
        throw new Error("no")
      })
    const headers = { "idempotency-key": "k" }
    const send = async () => {
      const req = new Request("http://x/", { method: "POST", headers })
      setClientIp(req, "198.51.100.31")
      return (await app.fetch(req)).status
    }
    expect(await send()).toBe(500)
    const after = renewals
    expect(after).toBeGreaterThan(1)
    await Bun.sleep(50)
    expect(renewals).toBe(after)
    expect(await send()).toBe(500) // not 409
    store.renew!("other", 60_000)
    expect(await store.lock("other", 10)).toBe(true)
  })

  test("a very long lockMs doesn't renew in a loop, and old stores still work", async () => {
    let renewals = 0
    const { renew: _, ...old } = memoryStore()
    for (const store of [{ ...memoryStore(), renew: () => void renewals++ }, old]) {
      const app = new Hyper().use(idempotency({ store, lockMs: 1e12 })).post("/", async () => {
        await Bun.sleep(20)
        return "ok"
      })
      const headers = { "idempotency-key": "k" }
      const req = new Request("http://x/", { method: "POST", headers })
      setClientIp(req, "198.51.100.32")
      const res = await app.fetch(req)
      expect(res.status).toBe(200)
    }
    expect(renewals).toBe(0)
  })
})
