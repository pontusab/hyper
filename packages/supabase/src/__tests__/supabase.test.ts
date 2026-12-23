import { describe, expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import {
  type SupabaseAuthenticator,
  type SupabaseDatabaseEvent,
  requireSession,
  supabaseAuth,
  supabaseWebhook,
} from "../index.ts"

function fakeSupabase(
  validToken: string,
  claims: Record<string, unknown> = {
    sub: "user_123",
    email: "ada@example.com",
    role: "authenticated",
    session_id: "sess_1",
  },
): { client: SupabaseAuthenticator; calls: number; lastOptions: unknown } {
  const state = { calls: 0, lastOptions: undefined as unknown }
  const client: SupabaseAuthenticator = {
    auth: {
      async getClaims(jwt?: string, options?: unknown) {
        state.calls += 1
        state.lastOptions = options
        if (jwt === validToken) {
          return {
            data: {
              claims: claims as never,
              header: { alg: "ES256", typ: "JWT" } as never,
              signature: new Uint8Array(),
            },
            error: null,
          }
        }
        return { data: null, error: new Error("invalid jwt") as never }
      },
    },
  }
  return {
    client,
    get calls() {
      return state.calls
    },
    get lastOptions() {
      return state.lastOptions
    },
  }
}

function signStandardWebhook(
  secret: string,
  body: string,
  id = "msg_1",
  ts = Math.floor(Date.now() / 1000),
) {
  const rawKey = secret.replace(/^v\d+,/, "").replace(/^whsec_/, "")
  const key = Buffer.from(rawKey, "base64")
  const sig = new Bun.CryptoHasher("sha256", key).update(`${id}.${ts}.${body}`).digest("base64")
  return {
    "webhook-id": id,
    "webhook-timestamp": String(ts),
    "webhook-signature": `v1,${sig}`,
  }
}

describe("@hyper/supabase", () => {
  test("verifies Bearer JWT via getClaims and caches lookup once per request", async () => {
    const mock = fakeSupabase("good.jwt.token")
    const app = new Hyper()
      .use(supabaseAuth(mock.client))
      .use(requireSession())
      .get("/me", async ({ ctx }) => {
        const a = await ctx.auth.require()
        const b = await ctx.auth.session()
        return { id: a.userId, email: a.email, role: a.role, same: a === b }
      })

    const res = await app.fetch(
      new Request("http://localhost/me", {
        headers: { authorization: "Bearer good.jwt.token" },
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: "user_123",
      email: "ada@example.com",
      role: "authenticated",
      same: true,
    })
    expect(mock.calls).toBe(1)
  })

  test("rejects missing, malformed, or invalid tokens with 401", async () => {
    const mock = fakeSupabase("good.jwt.token")
    const app = new Hyper()
      .use(supabaseAuth(mock.client))
      .use(requireSession())
      .get("/me", async ({ ctx }) => ({
        id: (await ctx.auth.require()).userId,
      }))

    expect((await app.fetch(new Request("http://localhost/me"))).status).toBe(401)
    expect(
      (
        await app.fetch(
          new Request("http://localhost/me", { headers: { authorization: "Basic abc" } }),
        )
      ).status,
    ).toBe(401)
    expect(
      (
        await app.fetch(
          new Request("http://localhost/me", { headers: { authorization: "Bearer wrong" } }),
        )
      ).status,
    ).toBe(401)
    // Only the Bearer request should hit getClaims().
    expect(mock.calls).toBe(1)
  })

  test("rejects tokens whose claims lack a non-empty sub", async () => {
    const mock = fakeSupabase("nosub.jwt", { email: "ada@example.com" })
    const app = new Hyper()
      .use(supabaseAuth(mock.client))
      .get("/me", async ({ ctx }) => ({ session: await ctx.auth.session() }))

    const res = await app.fetch(
      new Request("http://localhost/me", { headers: { authorization: "Bearer nosub.jwt" } }),
    )
    expect(await res.json()).toEqual({ session: null })
  })

  test("supports custom getToken and static jwks", async () => {
    const jwks = { keys: [{ kty: "EC", kid: "k1" }] as never }
    const mock = fakeSupabase("cookie_jwt")
    const app = new Hyper()
      .use(
        supabaseAuth(mock.client, {
          getToken: (req) => req.headers.get("x-supabase-token"),
          jwks,
        }),
      )
      .get("/me", async ({ ctx }) => ({ id: (await ctx.auth.require()).userId }))

    const res = await app.fetch(
      new Request("http://localhost/me", { headers: { "x-supabase-token": "cookie_jwt" } }),
    )
    expect(res.status).toBe(200)
    expect(mock.lastOptions).toEqual({ jwks })
  })

  test("supabaseWebhook verifies v1,whsec_ signatures, dispatches typed events, and rotates secrets", async () => {
    const secretA = `v1,whsec_${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64")}`
    const secretB = `v1,whsec_${Buffer.from("fedcba9876543210fedcba9876543210").toString("base64")}`
    const received: Array<{ id: string; table: string; rowId: unknown }> = []

    const app = new Hyper().use(
      supabaseWebhook<SupabaseDatabaseEvent<{ readonly id: string }>>({
        secret: [secretA, secretB],
        on: {
          INSERT(event, { id }) {
            received.push({ id, table: event.table, rowId: event.record?.id })
          },
        },
      }),
    )

    const payload = JSON.stringify({
      type: "INSERT",
      table: "profiles",
      schema: "public",
      record: { id: "prof_1" },
      old_record: null,
    })

    // Signed with rotated secret B -> accepted
    const res = await app.fetch(
      new Request("http://localhost/webhooks/supabase", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...signStandardWebhook(secretB, payload, "msg_rot_1"),
        },
        body: payload,
      }),
    )
    expect(res.status).toBe(200)
    expect(received).toEqual([{ id: "msg_rot_1", table: "profiles", rowId: "prof_1" }])

    // Tampered payload -> 401
    const bad = await app.fetch(
      new Request("http://localhost/webhooks/supabase", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...signStandardWebhook(secretA, payload, "msg_tampered"),
        },
        body: payload.replace("prof_1", "prof_2"),
      }),
    )
    expect(bad.status).toBe(401)
  })
})
