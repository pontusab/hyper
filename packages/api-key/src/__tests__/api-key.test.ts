import { describe, expect, test } from "bun:test"
import { Hyper, ok } from "@hyper/core"
import { apiKey } from "../index.ts"

describe("@hyper/api-key", () => {
  test("authenticates static keys via Bearer or x-api-key header", async () => {
    const app = new Hyper()
      .use(
        apiKey({
          keys: {
            sk_live_abc123: { id: "org_1", scopes: ["read", "write"] },
          },
          prefix: "sk_live_",
        }),
      )
      .get("/me", ({ ctx }) => ok({ id: ctx.apiKey?.id }))

    const missing = await app.fetch(new Request("http://local/me"))
    expect(missing.status).toBe(401)
    expect(missing.headers.get("www-authenticate")).toContain("Bearer")

    const badPrefix = await app.fetch(
      new Request("http://local/me", { headers: { "x-api-key": "pk_bad" } }),
    )
    expect(badPrefix.status).toBe(401)

    const viaHeader = await app.fetch(
      new Request("http://local/me", { headers: { "x-api-key": "sk_live_abc123" } }),
    )
    expect(viaHeader.status).toBe(200)
    expect(await viaHeader.json()).toEqual({ id: "org_1" })

    const viaBearer = await app.fetch(
      new Request("http://local/me", { headers: { authorization: "Bearer sk_live_abc123" } }),
    )
    expect(viaBearer.status).toBe(200)
  })

  test("enforces required scopes and returns 403 when insufficient", async () => {
    const app = new Hyper()
      .use(
        apiKey({
          keys: {
            k_read: { id: "reader", scopes: ["read"] },
            k_admin: { id: "admin", scopes: ["read", "admin"] },
          },
          scopes: ["admin"],
        }),
      )
      .get("/admin", ({ ctx }) => ok({ id: ctx.apiKey?.id }))

    const denied = await app.fetch(
      new Request("http://local/admin", { headers: { "x-api-key": "k_read" } }),
    )
    expect(denied.status).toBe(403)

    const allowed = await app.fetch(
      new Request("http://local/admin", { headers: { "x-api-key": "k_admin" } }),
    )
    expect(allowed.status).toBe(200)
  })

  test("supports async verify callback with TTL caching", async () => {
    let calls = 0
    const app = new Hyper()
      .use(
        apiKey({
          cacheTtlMs: 60_000,
          verify: async (key) => {
            calls += 1
            return key === "secret_key" ? { id: "u_99" } : null
          },
        }),
      )
      .get("/data", ({ ctx }) => ok({ id: ctx.apiKey?.id }))

    const r1 = await app.fetch(
      new Request("http://local/data", { headers: { "x-api-key": "secret_key" } }),
    )
    const r2 = await app.fetch(
      new Request("http://local/data", { headers: { "x-api-key": "secret_key" } }),
    )
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(calls).toBe(1)
  })

  test("throws at boot when neither keys nor verify is provided", () => {
    expect(() => apiKey({})).toThrow(/keys/)
  })
})

test("refuses to boot with an empty key", () => {
  expect(() => apiKey({ keys: [""] })).toThrow(/empty key/)
  expect(() => apiKey({ keys: [undefined as unknown as string] })).toThrow(/empty key/)
  expect(() => apiKey({ keys: { "": { id: "admin" } } })).toThrow(/empty key/)
})

test("rejects every falsy return value from verify (0, empty string, NaN)", async () => {
  const rows = new Map<string, unknown>([
    ["zero", 0],
    ["empty", ""],
    ["nan", Number.NaN],
    ["active", 1],
  ])
  const app = new Hyper()
    .use(apiKey({ verify: (key) => rows.get(key) as never }))
    .get("/", ({ ctx }) => ok({ id: ctx.apiKey?.id }))

  for (const k of ["zero", "empty", "nan", "missing"]) {
    const res = await app.fetch(new Request("http://local/", { headers: { "x-api-key": k } }))
    expect(res.status).toBe(401)
  }
  const okRes = await app.fetch(
    new Request("http://local/", { headers: { "x-api-key": "active" } }),
  )
  expect(okRes.status).toBe(200)
  expect(await okRes.json()).toEqual({ id: "verified" })
})

test("strips CR/LF and quotes from realm in WWW-Authenticate", async () => {
  const app = new Hyper()
    .use(apiKey({ keys: ["k1"], realm: 'my"realm\r\nX-Evil: 1' }))
    .get("/", () => ok({ ok: true }))
  const res = await app.fetch(new Request("http://local/"))
  expect(res.status).toBe(401)
  expect(res.headers.get("www-authenticate")).toBe('Bearer realm="myrealmX-Evil: 1"')
})
