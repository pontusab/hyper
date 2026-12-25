import { describe, expect, test } from "bun:test"
import { Hyper, app, route } from "@hyper/core"
import { csrfGuard, memorySessions, session, validateSessionSecret } from "../index.ts"

const SECRET = "s".repeat(32)

describe("@hyper/session", () => {
  const store = memorySessions()
  const mw = session({ secret: SECRET, secure: false, store })
  const login = route
    .post("/login")
    .use(mw)
    .handle((c) => {
      c.ctx.session?.set("userId", "u-1")
      return { ok: true }
    })
  const me = route
    .get("/me")
    .use(mw)
    .handle((c) => ({ userId: c.ctx.session?.get<string>("userId") ?? null }))
  const a = app({ routes: [login, me] })

  test("issues signed cookie and round-trips data", async () => {
    const r1 = await a.fetch(new Request("http://local/login", { method: "POST" }))
    const cookie = r1.headers.get("set-cookie")
    expect(cookie).toContain("hyper.sid=")
    expect(cookie).toContain("HttpOnly")
    const c = cookie!.split(";")[0]!
    const r2 = await a.fetch(new Request("http://local/me", { headers: { cookie: c } }))
    const b = (await r2.json()) as { userId: string | null }
    expect(b.userId).toBe("u-1")
  })

  test("tampered cookie yields no session", async () => {
    const r = await a.fetch(
      new Request("http://local/me", { headers: { cookie: "hyper.sid=tampered.value" } }),
    )
    const b = (await r.json()) as { userId: string | null }
    expect(b.userId ?? null).toBe(null)
  })

  test("validateSessionSecret: short secrets throw", () => {
    expect(() => validateSessionSecret("short")).toThrow(/minimum is 32/)
  })

  test("session({ secret: short }) refuses to install", () => {
    expect(() => session({ secret: "short", secure: false })).toThrow(/minimum is 32/)
  })
})

describe("@hyper/session CSRF double-submit", () => {
  const store = memorySessions()
  const mw = session({ secret: SECRET, secure: false, store })
  const csrf = csrfGuard({ secure: false })
  const login = route
    .post("/login")
    .use(mw)
    .use(csrf)
    .handle((c) => {
      c.ctx.session?.set("uid", "u1")
      return { ok: true }
    })
  const mutate = route
    .post("/mutate")
    .use(mw)
    .use(csrf)
    .handle(() => ({ mutated: true }))
  const safe = route
    .get("/safe")
    .use(mw)
    .use(csrf)
    .handle(() => ({ safe: true }))
  const a = app({ routes: [login, mutate, safe] })

  test("issues a csrf cookie alongside the session cookie on login", async () => {
    const r = await a.fetch(new Request("http://local/login", { method: "POST" }))
    const setCookies = r.headers.getSetCookie()
    expect(setCookies.some((c) => c.startsWith("hyper.sid="))).toBe(true)
    expect(setCookies.some((c) => c.startsWith("csrf="))).toBe(true)
  })

  test("POST without matching x-csrf-token is rejected 403", async () => {
    const r1 = await a.fetch(new Request("http://local/login", { method: "POST" }))
    const sid = r1.headers
      .getSetCookie()
      .find((c) => c.startsWith("hyper.sid="))!
      .split(";")[0]!
    const csrf = r1.headers
      .getSetCookie()
      .find((c) => c.startsWith("csrf="))!
      .split(";")[0]!
    const r2 = await a.fetch(
      new Request("http://local/mutate", {
        method: "POST",
        headers: { cookie: `${sid}; ${csrf}` },
      }),
    )
    expect(r2.status).toBe(403)
    const body = (await r2.json()) as { error: { code: string } }
    expect(body.error.code).toBe("csrf_token_mismatch")
  })

  test("POST with matching x-csrf-token passes", async () => {
    const r1 = await a.fetch(new Request("http://local/login", { method: "POST" }))
    const sid = r1.headers
      .getSetCookie()
      .find((c) => c.startsWith("hyper.sid="))!
      .split(";")[0]!
    const csrfPair = r1.headers
      .getSetCookie()
      .find((c) => c.startsWith("csrf="))!
      .split(";")[0]!
    const csrfValue = csrfPair.split("=", 2)[1]!
    const r2 = await a.fetch(
      new Request("http://local/mutate", {
        method: "POST",
        headers: { cookie: `${sid}; ${csrfPair}`, "x-csrf-token": csrfValue },
      }),
    )
    expect(r2.status).toBe(200)
  })

  test("GET never requires csrf token", async () => {
    const r1 = await a.fetch(new Request("http://local/login", { method: "POST" }))
    const sid = r1.headers
      .getSetCookie()
      .find((c) => c.startsWith("hyper.sid="))!
      .split(";")[0]!
    const r2 = await a.fetch(new Request("http://local/safe", { headers: { cookie: sid } }))
    expect(r2.status).toBe(200)
  })

  test("rejects a CSRF token planted before login and rotates on regenerate()", async () => {
    const s = memorySessions()
    const appWithRegen = new Hyper()
      .use(session({ secret: SECRET, secure: false, store: s }))
      .use(csrfGuard({ secure: false }))
      .post("/login", ({ ctx }) => {
        ctx.session!.regenerate()
        ctx.session!.set("user", "ann")
        return "ok"
      })
      .post("/pay", () => "paid")
      .post("/logout", ({ ctx }) => {
        ctx.session!.destroy()
        return "bye"
      })

    const post = (path: string, headers: Record<string, string>) =>
      appWithRegen.fetch(new Request(`http://local${path}`, { method: "POST", headers }))

    const login1 = await post("/login", { cookie: "csrf=planted" })
    const cookies1 = login1.headers.getSetCookie()
    const sid1 = cookies1.find((c) => c.startsWith("hyper.sid="))!.split(";")[0]!
    const csrf1Pair = cookies1.find((c) => c.startsWith("csrf="))!.split(";")[0]!
    const csrf1 = csrf1Pair.split("=", 2)[1]!
    expect(csrf1).not.toBe("planted")

    // Planted pre-login token must fail even when cookie and header agree.
    const planted = await post("/pay", {
      cookie: `csrf=planted; ${sid1}`,
      "x-csrf-token": "planted",
    })
    expect(planted.status).toBe(403)

    // Session-bound token from login succeeds.
    const okPay = await post("/pay", {
      cookie: `${csrf1Pair}; ${sid1}`,
      "x-csrf-token": csrf1,
    })
    expect(okPay.status).toBe(200)

    // Regenerating the session issues a new CSRF token and invalidates the old one.
    const login2 = await post("/login", {
      cookie: `${csrf1Pair}; ${sid1}`,
      "x-csrf-token": csrf1,
    })
    expect(login2.status).toBe(200)
    const cookies2 = login2.headers.getSetCookie()
    const sid2 = cookies2.find((c) => c.startsWith("hyper.sid="))!.split(";")[0]!
    const csrf2Pair = cookies2.find((c) => c.startsWith("csrf="))!.split(";")[0]!
    const csrf2 = csrf2Pair.split("=", 2)[1]!
    expect(csrf2).not.toBe(csrf1)

    const stale = await post("/pay", {
      cookie: `${csrf1Pair}; ${sid2}`,
      "x-csrf-token": csrf1,
    })
    expect(stale.status).toBe(403)

    const fresh = await post("/pay", {
      cookie: `${csrf2Pair}; ${sid2}`,
      "x-csrf-token": csrf2,
    })
    expect(fresh.status).toBe(200)

    // Destroying the session clears the csrf cookie.
    const out = await post("/logout", {
      cookie: `${csrf2Pair}; ${sid2}`,
      "x-csrf-token": csrf2,
    })
    expect(out.status).toBe(200)
    expect(out.headers.getSetCookie().some((c) => c.startsWith("csrf=; Max-Age=0"))).toBe(true)
  })
})

describe("@hyper/session lifecycle", () => {
  test("a logout isn't undone by a slower request that already loaded the session", async () => {
    const store = memorySessions()
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const a = new Hyper()
      .use(session({ secret: SECRET, secure: false, store }))
      .post("/login", ({ ctx }) => {
        ctx.session?.set("uid", "u1")
        return { ok: true }
      })
      .post("/logout", ({ ctx }) => {
        ctx.session?.destroy()
        return { ok: true }
      })
      .post("/slow", async ({ ctx }) => {
        await gate
        ctx.session?.set("seen", true)
        return { ok: true }
      })
      .get("/me", ({ ctx }) => ({ uid: ctx.session?.get("uid") ?? null }))
      .build()
    const call = (method: string, path: string, cookie = ""): Promise<Response> =>
      Promise.resolve(a.fetch(new Request(`http://local${path}`, { method, headers: { cookie } })))

    const login = await call("POST", "/login")
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!
    expect(await (await call("GET", "/me", cookie)).json()).toEqual({ uid: "u1" })

    const slow = call("POST", "/slow", cookie)
    await Bun.sleep(1)
    await call("POST", "/logout", cookie)
    release()
    await slow
    expect(await (await call("GET", "/me", cookie)).json()).toEqual({ uid: null })
  })

  test("memorySessions caps stored sessions with maxEntries", async () => {
    const store = memorySessions({ maxEntries: 2 })
    await store.set("s1", { u: 1 }, 60_000)
    await store.set("s2", { u: 2 }, 60_000)
    await store.set("s3", { u: 3 }, 60_000)
    expect(await store.get("s1")).toBeUndefined()
    expect(await store.get("s2")).toEqual({ u: 2 })
    expect(await store.get("s3")).toEqual({ u: 3 })
  })

  test("SessionHandle encapsulates internal state and never exposes the signing secret", async () => {
    const SECRET = "super-secret-session-signing-key-value-32chars"
    const a = new Hyper()
      .use(session({ secret: SECRET }))
      .get("/inspect", ({ ctx }) => {
        ctx.session?.set("uid", "u1")
        return {
          keys: Object.keys(ctx.session ?? {}),
          json: JSON.stringify(ctx.session),
          hasSecretProp: "_secret" in (ctx.session ?? {}),
        }
      })
      .build()
    const res = await a.fetch(new Request("http://local/inspect"))
    const body = (await res.json()) as {
      keys: string[]
      json: string
      hasSecretProp: boolean
    }
    expect(body.keys).toEqual([])
    expect(body.hasSecretProp).toBe(false)
    expect(body.json).not.toContain(SECRET)
  })

  test("rejects empty secret even when allowShortSecret: true is set", () => {
    expect(() => session({ secret: "", allowShortSecret: true })).toThrow(/missing or empty/i)
    expect(() => session({ secret: "short-dev-key", allowShortSecret: true })).not.toThrow()
  })
})
