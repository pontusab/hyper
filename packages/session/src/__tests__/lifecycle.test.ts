import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { exists, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hyper } from "@hyper/core"
import { type SessionConfig, type SessionStore, memorySessions, session } from "../index.ts"
import { sqliteSessions } from "../sqlite.ts"

let dir = ""
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "hyper-session-"))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

const secret = "s".repeat(32)
function setup(config: Partial<SessionConfig> = {}) {
  const app = new Hyper()
    .use(session({ secret, ...config }))
    .get("/read", ({ ctx }) => ({ user: ctx.session!.get("user") ?? null }))
    .get("/login", ({ ctx }) => {
      ctx.session!.regenerate()
      ctx.session!.set("user", "ada")
      return {}
    })
    .get("/logout", ({ ctx }) => {
      ctx.session!.destroy()
      return {}
    })
    .get("/both", ({ ctx }) => {
      ctx.session!.set("user", "ada")
      ctx.session!.destroy()
      return {}
    })
  return async (path: string, cookie = "") => {
    const res = await app.fetch(
      new Request(`http://local${path}`, { headers: cookie ? { cookie } : {} }),
    )
    const set = res.headers.getSetCookie()
    return { set, cookie: set[0]?.split(";")[0] ?? "", body: await res.json() }
  }
}

const stores: [string, () => SessionStore][] = [
  ["memory", memorySessions],
  ["sqlite", () => sqliteSessions({ path: join(dir, crypto.randomUUID(), "s.sqlite") })],
]

describe.each(stores)("sessions in %s", (_name, store) => {
  test("log in, read, log out", async () => {
    const send = setup({ store: store() })
    const { cookie } = await send("/login")
    expect((await send("/read", cookie)).body).toEqual({ user: "ada" })
    const out = await send("/logout", cookie)
    expect(out.set[0]).toContain("Max-Age=0")
    expect((await send("/read", cookie)).body).toEqual({ user: null })
  })

  test("logging in replaces the ID, and the old one stops working", async () => {
    const send = setup({ store: store() })
    const first = (await send("/login")).cookie
    const second = (await send("/login", first)).cookie
    expect(second).not.toBe(first)
    expect((await send("/read", first)).body).toEqual({ user: null })
    expect((await send("/read", second)).body).toEqual({ user: "ada" })
  })

  test("a session destroyed in the request that made it is never saved", async () => {
    const send = setup({ store: store() })
    expect((await send("/both")).set).toEqual([])
  })

  test("visitors without data get no cookie", async () => {
    const send = setup({ store: store() })
    expect((await send("/read")).set).toEqual([])
  })
})

test("cookie attributes follow the config", async () => {
  const strict = await setup()("/login")
  expect(strict.set[0]).toContain("HttpOnly; SameSite=Lax; Secure")
  const local = await setup({ secure: false, sameSite: "Strict", cookieName: "sid", ttlMs: 5000 })(
    "/login",
  )
  expect(local.set[0]).toMatch(/^sid=.*Max-Age=5; HttpOnly; SameSite=Strict$/)
})

test("rolling: false leaves the expiry alone when nothing changed", async () => {
  const send = setup({ rolling: false })
  const { cookie } = await send("/login")
  expect((await send("/read", cookie)).set).toEqual([])
})

test("sqlite creates its folder, survives a restart, and drops expired sessions", async () => {
  const path = join(dir, "a", "b", "s.sqlite")
  const before = sqliteSessions({ path })
  before.set("live", { n: 1 }, 60_000)
  before.set("old", { n: 2 }, -1)
  before.close()
  expect(await exists(path)).toBe(true)
  const after = sqliteSessions({ path })
  expect(await after.get("live")).toEqual({ n: 1 })
  expect(await after.get("old")).toBeUndefined()
  after.close()
})
