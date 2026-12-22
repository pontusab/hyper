import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { type TestRedis, hasRedis, startRedis } from "../../../../tools/test-redis.ts"
import { Hyper } from "@hyper/core"
import { session } from "../index.ts"
import { redisSessions } from "../redis.ts"

let redis: TestRedis
describe.skipIf(!hasRedis)("@hyper/session/redis", () => {
  beforeAll(async () => {
    redis = await startRedis()
  })
  afterAll(() => redis?.stop())
  const store = () => redisSessions({ client: redis.connect(), prefix: redis.prefix })

  test("a session made on one server works on another, and signing out ends it on both", async () => {
    const server = () =>
      new Hyper()
        .use(session({ secret: "s".repeat(32), store: store() }))
        .get("/read", ({ ctx }) => ({ user: ctx.session!.get("user") ?? null }))
        .post("/login", ({ ctx }) => {
          ctx.session!.set("user", "ada")
          return {}
        })
        .post("/logout", ({ ctx }) => {
          ctx.session!.destroy()
          return {}
        })
    const [a, b] = [server(), server()]
    const call = async (app: typeof a, path: string, method = "GET", cookie = "") =>
      app.fetch(new Request(`http://x${path}`, { method, headers: { cookie } }))
    const cookie = (await call(a, "/login", "POST")).headers.get("set-cookie")!.split(";")[0]!
    expect(await (await call(b, "/read", "GET", cookie)).json()).toEqual({ user: "ada" })
    await call(b, "/logout", "POST", cookie)
    expect(await (await call(a, "/read", "GET", cookie)).json()).toEqual({ user: null })
  })

  test("expires, and touch extends the time without bringing a session back", async () => {
    const s = store()
    await s.set("short", { n: 1 }, 150)
    await s.set("kept", { n: 2 }, 150)
    expect(await s.touch("kept", 60_000)).toBe(true)
    await Bun.sleep(250)
    expect(await s.get("short")).toBeUndefined()
    expect(await s.touch("short", 60_000)).toBe(false)
    expect(await s.get("kept")).toEqual({ n: 2 })
  })

  test("accepts a fractional time to live", async () => {
    const s = store()
    await s.set("fraction", { n: 1 }, 1000.5)
    expect(await s.touch("fraction", 2000.5)).toBe(true)
  })
})
