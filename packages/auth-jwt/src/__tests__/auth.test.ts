import { describe, expect, test } from "bun:test"
import { Hyper, app, route } from "@hyper/core"
import {
  MIN_JWT_SECRET_BYTES,
  authJwt,
  authJwtPlugin,
  compileJwtVerifier,
  installAuthMethod,
  validateJwtSecret,
  verifyJwt,
} from "../index.ts"

const SECRET = "test-secret-that-is-exactly-32-b"
const SECRET_2 = "second-test-secret-that-is-32-by"

async function signJwt(payload: Record<string, unknown>, secret = SECRET): Promise<string> {
  const header = { alg: "HS256", typ: "JWT" }
  const enc = (o: unknown) =>
    btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  const body = `${enc(header)}.${enc(payload)}`
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)))
  let s = ""
  for (let i = 0; i < sig.length; i++) s += String.fromCharCode(sig[i]!)
  const b64 = btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  return `${body}.${b64}`
}

describe("@hyper/auth-jwt", () => {
  const mw = authJwt({ secret: SECRET, algorithms: ["HS256"] })
  installAuthMethod(mw)
  const protectedRoute = route
    .get("/me")
    .use(mw)
    .handle((c) => ({ sub: (c.ctx.user as { sub: string }).sub }))
  const a = app({ routes: [protectedRoute] })

  test("accepts a valid HS256 token", async () => {
    const token = await signJwt({ sub: "user-1", exp: Math.floor(Date.now() / 1000) + 60 })
    const res = await a.fetch(
      new Request("http://local/me", { headers: { authorization: `Bearer ${token}` } }),
    )
    expect(res.status).toBe(200)
    const j = (await res.json()) as { sub: string }
    expect(j.sub).toBe("user-1")
  })

  test("rejects missing token", async () => {
    const res = await a.fetch(new Request("http://local/me"))
    expect(res.status).toBe(401)
    expect(res.headers.get("www-authenticate")).toContain("Bearer")
  })

  test("rejects expired token", async () => {
    const token = await signJwt({ sub: "u", exp: Math.floor(Date.now() / 1000) - 1000 })
    await expect(verifyJwt(token, { secret: SECRET })).rejects.toThrow(/expired/)
  })

  test("validateJwtSecret: short secret throws with a why/fix message", () => {
    expect(() => validateJwtSecret("short")).toThrow(/minimum is 32/)
  })

  test("authJwt({ secret: too_short }) refuses to install", () => {
    expect(() => authJwt({ secret: "short", algorithms: ["HS256"] })).toThrow(/minimum is 32/)
  })

  test("allowShortSecret: true permits short secrets (opt-in footgun)", () => {
    expect(() =>
      authJwt({ secret: "short", algorithms: ["HS256"], allowShortSecret: true }),
    ).not.toThrow()
  })

  test("MIN_JWT_SECRET_BYTES = 32", () => {
    expect(MIN_JWT_SECRET_BYTES).toBe(32)
  })

  test("compileJwtVerifier validates secrets at boot and refuses missing/empty secrets unconditionally", () => {
    expect(() => compileJwtVerifier({})).toThrow(/minimum is 32/)
    expect(() => compileJwtVerifier({ secret: "" })).toThrow(/missing or empty/)
    expect(() => compileJwtVerifier({ secret: new Uint8Array(0) })).toThrow(/missing or empty/)
    expect(() => compileJwtVerifier({ secret: "", allowShortSecret: true })).toThrow(
      /missing or empty/,
    )
    expect(() => compileJwtVerifier({ secret: new Uint8Array(0), allowShortSecret: true })).toThrow(
      /missing or empty/,
    )
    expect(() => compileJwtVerifier({ allowShortSecret: true })).toThrow(/missing or empty/)
    expect(() => compileJwtVerifier({ secret: "short" })).toThrow(/minimum is 32/)
    expect(() => compileJwtVerifier({ secret: "short", allowShortSecret: true })).not.toThrow()
  })
})

describe("authJwtPlugin", () => {
  const plugin = authJwtPlugin({ secret: SECRET })
  const me = ({ ctx }: { ctx: { user?: unknown } }) => ({ sub: (ctx.user as { sub: string }).sub })
  const status = async (a: { fetch: (r: Request) => Response | Promise<Response> }, path: string) =>
    (await a.fetch(new Request(`http://local${path}`))).status

  test("rejects requests without a token on every route, whatever the order", async () => {
    const a = new Hyper()
      .get("/before", () => ({}))
      .use(plugin)
      .get("/after/:id", () => ({}))
      .use(
        "/sub",
        new Hyper().get("/", () => ({})),
      )
      .build()
    for (const path of ["/before", "/after/1", "/sub"]) expect(await status(a, path)).toBe(401)

    const server = Bun.serve({
      port: 0,
      routes: a.routes as Record<string, Response>,
      fetch: a.fetch,
    })
    try {
      for (const path of ["/before", "/after/1", "/sub"]) {
        expect((await fetch(new URL(path, server.url))).status).toBe(401)
      }
    } finally {
      await server.stop(true)
    }
  })

  test("accepts a valid token and sets ctx.user", async () => {
    const a = new Hyper().use(plugin).get("/me", me)
    const token = await signJwt({ sub: "user-1", exp: Math.floor(Date.now() / 1000) + 60 })
    const res = await a.fetch(
      new Request("http://local/me", { headers: { authorization: `Bearer ${token}` } }),
    )
    expect(await res.json()).toEqual({ sub: "user-1" })
  })

  test("covers static text routes, and meta.auth: false opts out", async () => {
    const a = new Hyper()
      .use(plugin)
      .get("/version", "1.2.3")
      .post("/login", { meta: { auth: false } }, () => ({ ok: true }))
    expect(await status(a, "/version")).toBe(401)
    const login = await a.fetch(new Request("http://local/login", { method: "POST" }))
    expect(login.status).toBe(200)
  })

  test("works through app({ plugins }) and stays inside a sub-app", async () => {
    const r = route.get("/me").handle(() => ({}))
    expect(await status(app({ routes: [r], plugins: [plugin] }), "/me")).toBe(401)

    const parent = new Hyper()
      .use(
        "/private",
        new Hyper().use(plugin).get("/", () => ({})),
      )
      .get("/public", () => ({}))
    expect(await status(parent, "/private")).toBe(401)
    expect(await status(parent, "/public")).toBe(200)
  })

  test("rejects short secrets", () => {
    expect(() => authJwtPlugin({ secret: "short" })).toThrow(/minimum is 32/)
  })

  test("route.auth() only tags metadata so separate apps never leak verifiers", async () => {
    const pluginA = authJwtPlugin({ secret: SECRET })
    const pluginB = authJwtPlugin({ secret: SECRET_2 })
    type RouteWithAuth = ReturnType<typeof route.get> & { auth(): ReturnType<typeof route.get> }
    const makeRoute = () =>
      (route.get("/me") as RouteWithAuth).auth().handle(({ ctx }) => ({
        sub: (ctx.user as { sub: string }).sub,
      }))

    const appA = app({ routes: [makeRoute()], plugins: [pluginA] })
    const appB = app({ routes: [makeRoute()], plugins: [pluginB] })

    const tokenA = await signJwt({ sub: "alice", exp: Math.floor(Date.now() / 1000) + 60 }, SECRET)
    const tokenB = await signJwt({ sub: "bob", exp: Math.floor(Date.now() / 1000) + 60 }, SECRET_2)

    expect(
      (
        await appA.fetch(
          new Request("http://local/me", { headers: { authorization: `Bearer ${tokenA}` } }),
        )
      ).status,
    ).toBe(200)
    expect(
      (
        await appA.fetch(
          new Request("http://local/me", { headers: { authorization: `Bearer ${tokenB}` } }),
        )
      ).status,
    ).toBe(401)
    expect(
      (
        await appB.fetch(
          new Request("http://local/me", { headers: { authorization: `Bearer ${tokenB}` } }),
        )
      ).status,
    ).toBe(200)
    expect(
      (
        await appB.fetch(
          new Request("http://local/me", { headers: { authorization: `Bearer ${tokenA}` } }),
        )
      ).status,
    ).toBe(401)
  })
})

describe("@hyper/auth-jwt rejects", () => {
  const a = new Hyper()
    .use(
      authJwt({
        secret: SECRET,
        loadUser: async (p) => (p.sub === "deleted" ? null : { id: p.sub }),
      }),
    )
    .get("/me", ({ ctx }) => ({ user: ctx.user }))
    .build()
  const get = async (token: string): Promise<{ status: number; body: string }> => {
    const res = await a.fetch(
      new Request("http://local/me", { headers: { authorization: `Bearer ${token}` } }),
    )
    return { status: res.status, body: await res.text() }
  }

  test("tokens that aren't JSON, with a 401 rather than a 500", async () => {
    for (const token of ["a.b.c", "bnVsbA.bnVsbA.x", "W10.W10.x", ".."]) {
      expect((await get(token)).status).toBe(401)
    }
  })

  test("a string exp, which would otherwise never expire", async () => {
    expect((await get(await signJwt({ sub: "u", exp: "1" }))).status).toBe(401)
  })

  test("a valid token whose user no longer exists", async () => {
    expect((await get(await signJwt({ sub: "u" }))).status).toBe(200)
    const gone = await get(await signJwt({ sub: "deleted" }))
    expect(gone.status).toBe(401)
    expect(gone.body).toContain("unknown_user")
  })

  test("tokens with unsupported RFC 7515 crit headers or malleable non-base64url padding", async () => {
    const valid = await signJwt({ sub: "u" })
    expect((await get(valid)).status).toBe(200)
    // Appending non-base64url chars or '=' padding must not pass verification.
    expect((await get(`${valid}=`)).status).toBe(401)
    expect((await get(`${valid}!`)).status).toBe(401)

    // Sign a token declaring an unsupported critical extension (`crit`).
    const enc = (o: unknown) =>
      btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
    const body = `${enc({ alg: "HS256", typ: "JWT", crit: ["x-required"] })}.${enc({ sub: "u" })}`
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    )
    const sig = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
    )
    let s = ""
    for (let i = 0; i < sig.length; i++) s += String.fromCharCode(sig[i]!)
    const critToken = `${body}.${btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`
    const res = await get(critToken)
    expect(res.status).toBe(401)
    expect(res.body).toContain("invalid_token")
  })

  test("loadUser rejects every falsy return value (sync and async)", async () => {
    const falsyBySub: Record<string, unknown> = {
      zero: 0,
      empty: "",
      falseVal: false,
      nan: Number.NaN,
      nullVal: null,
      undefVal: undefined,
    }
    for (const asyncMode of [false, true]) {
      const appFalsy = new Hyper()
        .use(
          authJwt({
            secret: SECRET,
            loadUser: (p) => {
              const val = p.sub && p.sub in falsyBySub ? falsyBySub[p.sub] : { id: p.sub }
              return asyncMode ? Promise.resolve(val) : val
            },
          }),
        )
        .get("/me", ({ ctx }) => ({ user: ctx.user }))
        .build()

      for (const sub of Object.keys(falsyBySub)) {
        const tok = await signJwt({ sub })
        const res = await appFalsy.fetch(
          new Request("http://local/me", { headers: { authorization: `Bearer ${tok}` } }),
        )
        expect(res.status, `${asyncMode ? "async" : "sync"}:${sub}`).toBe(401)
        expect(await res.text()).toContain("unknown_user")
      }
      const okTok = await signJwt({ sub: "valid" })
      const okRes = await appFalsy.fetch(
        new Request("http://local/me", { headers: { authorization: `Bearer ${okTok}` } }),
      )
      expect(okRes.status).toBe(200)
    }
  })

  test("narrows ctx.user and ctx.jwt at compile time for default and custom loadUser", async () => {
    const defaultGuard = authJwt({ secret: SECRET })
    const customGuard = authJwt({
      secret: SECRET,
      loadUser: (payload) =>
        payload.sub === "alice" ? { id: payload.sub, tier: "pro" as const } : null,
    })

    const typedApp = new Hyper()
      .get("/default", { use: [defaultGuard] }, ({ ctx }) => {
        const sub: string | undefined = ctx.user.sub
        const jwtSub: string | undefined = ctx.jwt.sub
        return { sub, jwtSub }
      })
      .get("/custom", { use: [customGuard] }, ({ ctx }) => {
        const id: string = ctx.user.id
        const tier: "pro" = ctx.user.tier
        return { id, tier }
      })
      .build()

    const tok = await signJwt({ sub: "alice" })
    const r1 = await typedApp.fetch(
      new Request("http://local/default", { headers: { authorization: `Bearer ${tok}` } }),
    )
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ sub: "alice", jwtSub: "alice" })

    const r2 = await typedApp.fetch(
      new Request("http://local/custom", { headers: { authorization: `Bearer ${tok}` } }),
    )
    expect(r2.status).toBe(200)
    expect(await r2.json()).toEqual({ id: "alice", tier: "pro" })
  })
})
