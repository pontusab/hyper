import { afterAll, describe, expect, spyOn, test } from "bun:test"
import { type KeyObject, generateKeyPairSync, sign } from "node:crypto"
import { Hyper } from "@hyper/core"
import { neonAuth, requireSession } from "../index.ts"

const signing = generateKeyPairSync("ed25519")
const otherKey = generateKeyPairSync("ed25519")
const KID = "0bf750ed-fb8f-4d57-bfd7-941418cf4996"

// Stands in for a branch's Managed Better Auth host, which serves its keys under the base URL.
const keyServer = { status: 200, hits: 0 }
const server = Bun.serve({
  port: 0,
  fetch(req) {
    keyServer.hits++
    if (new URL(req.url).pathname !== "/neondb/auth/.well-known/jwks.json") {
      return new Response("not found", { status: 404 })
    }
    const jwk = { ...signing.publicKey.export({ format: "jwk" }), alg: "EdDSA", kid: KID }
    return Response.json({ keys: [jwk] }, { status: keyServer.status })
  },
})
afterAll(() => server.stop(true))

const ORIGIN = `http://localhost:${server.port}`
const BASE_URL = `${ORIGIN}/neondb/auth`

function token(
  claims: Record<string, unknown> = {},
  { key = signing.privateKey, alg = "EdDSA" }: { key?: KeyObject; alg?: string } = {},
): string {
  const now = Math.floor(Date.now() / 1000)
  const part = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url")
  const payload: Record<string, unknown> = {
    iat: now,
    name: "Ada Lovelace",
    email: "ada@example.com",
    emailVerified: true,
    role: "authenticated",
    banned: false,
    id: "user_ada",
    sub: "user_ada",
    exp: now + 900,
    iss: ORIGIN,
    aud: ORIGIN,
    ...claims,
  }
  for (const [k, v] of Object.entries(payload)) {
    if (v === undefined) delete payload[k]
  }
  const input = `${part({ alg, kid: KID })}.${part(payload)}`
  return `${input}.${sign(null, Buffer.from(input), key).toString("base64url")}`
}

const bearer = (t: string) => ({ authorization: `Bearer ${t}` })

function guardedApp(auth = neonAuth({ baseUrl: BASE_URL })) {
  return new Hyper()
    .use(auth)
    .get("/session", async ({ ctx }) => ({ session: await ctx.auth.session() }))
    .use(requireSession())
    .get("/me", async ({ ctx }) => {
      const a = await ctx.auth.require()
      const b = await ctx.auth.session()
      return { ...a, same: a === b }
    })
}

describe("@hyper/neon", () => {
  test("verifies a Managed Better Auth token and maps its claims onto ctx.auth", async () => {
    const t = token({ o: { id: "org_1", slug: "acme", role: "owner" } })
    const res = await guardedApp().fetch(new Request("http://x/me", { headers: bearer(t) }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      userId: "user_ada",
      email: "ada@example.com",
      name: "Ada Lovelace",
      emailVerified: true,
      role: "authenticated",
      organization: { id: "org_1", slug: "acme", role: "owner" },
      token: t,
      same: true,
    })
    expect((body.claims as Record<string, unknown>).iss).toBe(ORIGIN)
  })

  test("caches JWKS keys across requests without refetching", async () => {
    const hitsBefore = keyServer.hits
    const app = guardedApp()
    const t = token()
    for (let i = 0; i < 3; i++) {
      const res = await app.fetch(new Request("http://x/me", { headers: bearer(t) }))
      expect(res.status).toBe(200)
    }
    expect(keyServer.hits - hitsBefore).toBe(1)
  })

  test("leaves organization out when absent, array, or missing a non-empty id", async () => {
    for (const o of [undefined, null, ["org_1"], { id: "" }, { id: "   " }]) {
      const res = await guardedApp().fetch(
        new Request("http://x/me", { headers: bearer(token({ o })) }),
      )
      expect(res.status).toBe(200)
      expect(await res.json()).not.toHaveProperty("organization")
    }
  })

  test("omits empty-string optional claims such as email, role, and org slug/role", async () => {
    const t = token({ email: "", role: "", o: { id: "org_1", slug: "", role: "" } })
    const res = await guardedApp().fetch(new Request("http://x/me", { headers: bearer(t) }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).not.toHaveProperty("email")
    expect(body).not.toHaveProperty("role")
    expect(body.organization).toEqual({ id: "org_1" })
  })

  test("rejects missing, malformed, multi-token, oversized, or non-Bearer Authorization headers with 401", async () => {
    const app = guardedApp()
    const valid = token()
    expect((await app.fetch(new Request("http://x/me"))).status).toBe(401)
    for (const authorization of [
      "Basic abc",
      "Bearer",
      "Bearer   ",
      "Bearer not.a.jwt",
      `Bearer ${valid} extra`,
      `Bearer ${"a".repeat(20_000)}`,
    ]) {
      const res = await app.fetch(new Request("http://x/me", { headers: { authorization } }))
      expect(res.status).toBe(401)
    }
    // Case-insensitive scheme and surrounding whitespace remain accepted.
    const ok = await app.fetch(
      new Request("http://x/me", { headers: { authorization: `  bearer   ${valid}  ` } }),
    )
    expect(ok.status).toBe(200)
  })

  test("treats tokens from another issuer/audience/key, expired, not-yet-valid, missing exp, blank sub, or banned as signed out", async () => {
    const app = guardedApp()
    const now = Math.floor(Date.now() / 1000)
    const bad = [
      token({ iss: "https://ep-other.neonauth.us-east-2.aws.neon.tech" }),
      token({ aud: "https://example.com" }),
      token({ exp: now - 120 }),
      token({ exp: undefined }),
      token({ nbf: now + 120 }),
      token({}, { key: otherKey.privateKey }),
      token({ sub: "" }),
      token({ sub: "   " }),
      token({ banned: true }),
    ]
    for (const t of bad) {
      const res = await app.fetch(new Request("http://x/session", { headers: bearer(t) }))
      expect(await res.json()).toEqual({ session: null })
    }
  })

  test("respects custom clockToleranceSec", async () => {
    const now = Math.floor(Date.now() / 1000)
    const justExpired = token({ exp: now - 10 })
    const strictApp = guardedApp(neonAuth({ baseUrl: BASE_URL, clockToleranceSec: 0 }))
    const tolerantApp = guardedApp(neonAuth({ baseUrl: BASE_URL, clockToleranceSec: 30 }))
    expect(
      (await strictApp.fetch(new Request("http://x/me", { headers: bearer(justExpired) }))).status,
    ).toBe(401)
    expect(
      (await tolerantApp.fetch(new Request("http://x/me", { headers: bearer(justExpired) })))
        .status,
    ).toBe(200)
  })

  test("refuses tokens that name a different algorithm, even with a valid key ID", async () => {
    const t = token({}, { alg: "HS256" })
    const res = await guardedApp().fetch(new Request("http://x/me", { headers: bearer(t) }))
    expect(res.status).toBe(401)
  })

  test("responds 503 when the keys can't be fetched, instead of signing the caller out", async () => {
    keyServer.status = 500
    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      const app = guardedApp(neonAuth({ baseUrl: BASE_URL }))
      const res = await app.fetch(new Request("http://x/me", { headers: bearer(token()) }))
      expect(res.status).toBe(503)
      expect(await res.json()).toMatchObject({ error: { code: "auth_unavailable" } })
    } finally {
      keyServer.status = 200
      logged.mockRestore()
    }
  })

  test("reads the token from sync and async custom getToken extractors", async () => {
    const syncApp = guardedApp(
      neonAuth({ baseUrl: BASE_URL, getToken: (req) => req.headers.get("x-neon-auth-token") }),
    )
    const asyncApp = guardedApp(
      neonAuth({
        baseUrl: BASE_URL,
        getToken: async (req) => req.headers.get("x-neon-auth-token"),
      }),
    )
    const headers = { "x-neon-auth-token": token() }
    expect((await syncApp.fetch(new Request("http://x/me", { headers }))).status).toBe(200)
    expect((await asyncApp.fetch(new Request("http://x/me", { headers }))).status).toBe(200)
  })

  test("accepts NEON_AUTH_JWKS_URL and a trailing slash on the base URL", async () => {
    for (const config of [
      { baseUrl: BASE_URL, jwksUrl: `${BASE_URL}/.well-known/jwks.json` },
      { baseUrl: `${BASE_URL}/` },
    ]) {
      const res = await guardedApp(neonAuth(config)).fetch(
        new Request("http://x/me", { headers: bearer(token()) }),
      )
      expect(res.status).toBe(200)
    }
  })

  test("shares one session lookup with a sub-app that uses the same value", async () => {
    let lookups = 0
    const auth = neonAuth({
      baseUrl: BASE_URL,
      getToken: (req) => {
        lookups++
        return req.headers.get("authorization")?.slice(7) ?? null
      },
    })
    const account = new Hyper()
      .use(auth)
      .use(requireSession())
      .get("/account", async ({ ctx }) => ({ id: (await ctx.auth.require()).userId }))
    // The root app's guard looks the session up first; the sub-app must reuse it.
    const app = new Hyper().use(auth).use(requireSession()).use(account)
    const res = await app.fetch(new Request("http://x/account", { headers: bearer(token()) }))
    expect(await res.json()).toEqual({ id: "user_ada" })
    expect(lookups).toBe(1)
  })

  test("fails fast at startup on invalid URLs, wrong hosts, credentials, query/hash, or bad numeric options", () => {
    expect(() => neonAuth({ baseUrl: "" })).toThrow(/baseUrl must be a URL/)
    expect(() => neonAuth({ baseUrl: "javascript:alert(1)" })).toThrow(/must use https/)
    expect(() =>
      neonAuth({ baseUrl: "http://ep-x.neonauth.us-east-2.aws.neon.tech/neondb/auth" }),
    ).toThrow(/must use https/)
    expect(() =>
      neonAuth({ baseUrl: "https://user:pass@ep-x.neonauth.us-east-2.aws.neon.tech/neondb/auth" }),
    ).toThrow(/embedded credentials/)
    expect(() => neonAuth({ baseUrl: `${BASE_URL}?foo=1` })).toThrow(/query string or fragment/)
    expect(() => neonAuth({ baseUrl: `${BASE_URL}#frag` })).toThrow(/query string or fragment/)
    expect(() =>
      neonAuth({ baseUrl: BASE_URL, jwksUrl: "https://attacker.example/.well-known/jwks.json" }),
    ).toThrow(/jwksUrl must be on/)
    expect(() =>
      neonAuth({
        baseUrl: "https://ep-x.neonauth.us-east-2.aws.neon.tech/neondb/auth",
        jwksUrl: "https://user:pass@ep-x.neonauth.us-east-2.aws.neon.tech/neondb/auth/jwks.json",
      }),
    ).toThrow(/embedded credentials/)
    for (const jwksMaxAgeMs of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => neonAuth({ baseUrl: BASE_URL, jwksMaxAgeMs })).toThrow(/jwksMaxAgeMs/)
    }
    for (const clockToleranceSec of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => neonAuth({ baseUrl: BASE_URL, clockToleranceSec })).toThrow(/clockToleranceSec/)
    }
  })
})
