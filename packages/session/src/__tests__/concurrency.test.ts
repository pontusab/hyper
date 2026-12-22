import { describe, expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { type SessionStore, memorySessions, session } from "../index.ts"
import { sqliteSessions } from "../sqlite.ts"

/** Returns copies and has no `touch`, like a store written before it existed. */
function plainStore(): SessionStore {
  const m = new Map<string, string>()
  return {
    async get(id) {
      const v = m.get(id)
      return v === undefined ? undefined : (JSON.parse(v) as Record<string, unknown>)
    },
    async set(id, data) {
      m.set(id, JSON.stringify(data))
    },
    async destroy(id) {
      m.delete(id)
    },
  }
}

const STORES: [string, () => SessionStore][] = [
  ["memory", memorySessions],
  ["sqlite", () => sqliteSessions({ path: ":memory:" })],
  ["a store without touch", plainStore],
]

describe.each(STORES)("%s", (_, makeStore) => {
  async function setup() {
    const store = makeStore()
    let release = () => {}
    const app = new Hyper()
      .use(session({ secret: "s".repeat(32), store }))
      .get("/all", ({ ctx }) => ({
        cart: ctx.session!.get("cart") ?? null,
        theme: ctx.session!.get("theme") ?? null,
      }))
      .get("/slow", async ({ ctx }) => {
        await new Promise<void>((r) => (release = r))
        return { cart: ctx.session!.get("cart") }
      })
      .post("/theme/slow", async ({ ctx }) => {
        await new Promise<void>((r) => (release = r))
        ctx.session!.set("theme", "dark")
        return {}
      })
      .post("/cart/:n", ({ ctx, params }) => {
        ctx.session!.set("cart", params.n)
        return {}
      })
      .post("/logout", ({ ctx }) => {
        ctx.session!.destroy()
        return {}
      })
      .post("/logout/fails", ({ ctx }) => {
        ctx.session!.destroy()
        throw Object.assign(new Error("teapot"), { status: 418 })
      })
      .post("/logout/fails-later", async ({ ctx }) => {
        ctx.session!.destroy()
        await Bun.sleep(1)
        throw new Error("later")
      })
    let cookie = ""
    const call = (path: string, method = "GET") =>
      Promise.resolve(app.fetch(new Request(`http://x${path}`, { method, headers: { cookie } })))
    cookie = (await call("/cart/1", "POST")).headers.get("set-cookie")!.split(";")[0]!
    const all = async () => (await call("/all")).json()
    /** Runs `during` while a request to `path` is waiting. */
    const while_ = async (path: string, method: string, during: () => Promise<unknown>) => {
      const pending = call(path, method)
      await Bun.sleep(5)
      await during()
      release()
      return pending
    }
    return { call, all, while_ }
  }

  test("a slow request that only reads doesn't undo a change", async () => {
    const { call, all, while_ } = await setup()
    const res = await while_("/slow", "GET", () => call("/cart/2", "POST"))
    expect(res.headers.get("set-cookie")).toContain("hyper.sid=")
    expect(await all()).toEqual({ cart: "2", theme: null })
  })

  test("two requests that set different keys keep both", async () => {
    const { call, all, while_ } = await setup()
    await while_("/theme/slow", "POST", () => call("/cart/2", "POST"))
    expect(await all()).toEqual({ cart: "2", theme: "dark" })
  })

  test("signing out isn't undone by a slow request", async () => {
    for (const [path, method] of [
      ["/slow", "GET"],
      ["/theme/slow", "POST"],
    ] as const) {
      const { call, all, while_ } = await setup()
      const res = await while_(path, method, () => call("/logout", "POST"))
      expect(res.headers.get("set-cookie")).toBeNull()
      expect(await all()).toEqual({ cart: null, theme: null })
    }
  })

  test("signing out works even when the handler fails afterwards", async () => {
    for (const path of ["/logout/fails", "/logout/fails-later"]) {
      const { call, all } = await setup()
      expect((await call(path, "POST")).status).toBeGreaterThanOrEqual(400)
      expect(await all()).toEqual({ cart: null, theme: null })
    }
  })
})

test.each([
  ["memory", memorySessions],
  ["sqlite", () => sqliteSessions({ path: ":memory:" })],
])("%s: touch extends a live session and reports a missing one", async (_, makeStore) => {
  const store = makeStore()
  await store.set("a", { n: 1 }, 40)
  expect(await store.touch!("a", 60_000)).toBe(true)
  await Bun.sleep(60)
  expect(await store.get("a")).toEqual({ n: 1 })
  expect(await store.touch!("missing", 60_000)).toBe(false)
  await store.set("old", {}, -10)
  expect(await store.touch!("old", 60_000)).toBe(false)
})
