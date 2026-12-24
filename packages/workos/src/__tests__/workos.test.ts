import { describe, expect, spyOn, test } from "bun:test"
import { Hyper, HyperError } from "@hyper/core"
import { WorkOS } from "@workos-inc/node"
import { type WorkOSAuthenticator, requireSession, workosAuth, workosWebhook } from "../index.ts"

const PASSWORD = "0123456789abcdef0123456789abcdef"

function fakeWorkOS(
  sessions: Record<
    string,
    | {
        authenticated: true
        user: { id: string; email: string }
        sessionId: string
        organizationId?: string
      }
    | { authenticated: false; refreshTo?: string }
  >,
): WorkOSAuthenticator {
  return {
    userManagement: {
      loadSealedSession({ sessionData }) {
        const entry = sessions[sessionData]
        return {
          async authenticate() {
            if (!entry || !entry.authenticated) {
              return { authenticated: false, reason: "invalid_jwt" } as never
            }
            return entry as never
          },
          async refresh() {
            if (entry && !entry.authenticated && entry.refreshTo) {
              return { authenticated: true, sealedSession: entry.refreshTo } as never
            }
            return { authenticated: false, reason: "invalid_grant" } as never
          },
        } as never
      },
    },
  }
}

describe("@hyper/workos", () => {
  test("verifies sealed session cookie and puts WorkOS session on ctx.auth", async () => {
    const client = fakeWorkOS({
      sealed_valid: {
        authenticated: true,
        user: { id: "user_01", email: "ada@acme.test" },
        sessionId: "sess_01",
        organizationId: "org_01",
      },
    })

    const app = new Hyper()
      .use(workosAuth(client, { cookiePassword: PASSWORD }))
      .use(requireSession())
      .get("/me", async ({ ctx }) => {
        const s = await ctx.auth.require()
        return { id: s.user.id, org: s.organizationId }
      })

    const ok = await app.fetch(
      new Request("http://localhost/me", {
        headers: { cookie: "other=1; wos-session=sealed_valid" },
      }),
    )
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ id: "user_01", org: "org_01" })

    // Missing or invalid cookie -> 401
    expect((await app.fetch(new Request("http://localhost/me"))).status).toBe(401)
    expect(
      (
        await app.fetch(
          new Request("http://localhost/me", { headers: { cookie: "wos-session=bad" } }),
        )
      ).status,
    ).toBe(401)
  })

  test("autoRefresh refreshes expired session and appends Set-Cookie without clobbering existing cookies", async () => {
    const client = fakeWorkOS({
      sealed_expired: { authenticated: false, refreshTo: "sealed_fresh" },
      sealed_fresh: {
        authenticated: true,
        user: { id: "user_01", email: "ada@acme.test" },
        sessionId: "sess_02",
      },
    })

    const app = new Hyper()
      .use(workosAuth(client, { cookiePassword: PASSWORD, autoRefresh: true }))
      .get("/me", async ({ ctx }) => {
        const s = await ctx.auth.require()
        return new Response(JSON.stringify({ id: s.user.id }), {
          headers: {
            "content-type": "application/json",
            "set-cookie": "theme=dark; Path=/",
          },
        })
      })

    const res = await app.fetch(
      new Request("http://localhost/me", {
        headers: { cookie: "wos-session=sealed_expired" },
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: "user_01" })
    const cookies = res.headers.getSetCookie()
    expect(cookies.some((c) => c.startsWith("theme=dark"))).toBe(true)
    expect(
      cookies.some(
        (c) =>
          c.startsWith("wos-session=sealed_fresh") &&
          c.includes("HttpOnly") &&
          c.includes("Secure") &&
          c.includes("SameSite=Lax"),
      ),
    ).toBe(true)
  })

  test("refuses short cookiePassword and unsafe cookie options at boot", () => {
    const client = fakeWorkOS({})
    expect(() => workosAuth(client, { cookiePassword: "too-short" })).toThrow(TypeError)
    for (const cookieName of ["", "bad;name", "bad\r\nname", "bad=name", "bad name"]) {
      expect(() => workosAuth(client, { cookiePassword: PASSWORD, cookieName })).toThrow(TypeError)
    }
    for (const path of ["/; Secure", "/\r\nSet-Cookie: evil=1", "/foo\nbar"]) {
      expect(() => workosAuth(client, { cookiePassword: PASSWORD, cookie: { path } })).toThrow(
        TypeError,
      )
    }
    for (const domain of ["acme.test; Path=/", "acme.test\r\nX: 1", "acme test"]) {
      expect(() => workosAuth(client, { cookiePassword: PASSWORD, cookie: { domain } })).toThrow(
        TypeError,
      )
    }
    expect(() =>
      workosAuth(client, {
        cookiePassword: PASSWORD,
        cookie: { sameSite: "none", secure: false },
      }),
    ).toThrow(TypeError)
    expect(() =>
      workosAuth(client, {
        cookiePassword: PASSWORD,
        cookie: { sameSite: "none" },
      }),
    ).not.toThrow()
    expect(() =>
      workosAuth(client, {
        cookiePassword: PASSWORD,
        cookie: { sameSite: "none", secure: true },
      }),
    ).not.toThrow()
  })

  test("autoRefresh preserves rotated Set-Cookie on thrown HyperError and 500 errors, and tags middleware", async () => {
    const client = fakeWorkOS({
      sealed_expired: { authenticated: false, refreshTo: "sealed_fresh" },
      sealed_fresh: {
        authenticated: true,
        user: { id: "user_01", email: "ada@acme.test" },
        sessionId: "sess_02",
      },
    })

    const app = new Hyper()
      .use(workosAuth(client, { cookiePassword: PASSWORD, autoRefresh: true }))
      .get("/forbidden", async ({ ctx }) => {
        await ctx.auth.require()
        throw new HyperError({ status: 403, code: "forbidden", message: "Admins only." })
      })
      .get("/boom", async ({ ctx }) => {
        await ctx.auth.require()
        throw new Error("secret db password leaked")
      })
      .build()

    expect(app.routeList[0]?.middlewareTags).toContain("@hyper/workos")

    const r403 = await app.fetch(
      new Request("http://localhost/forbidden", {
        headers: { cookie: "wos-session=sealed_expired" },
      }),
    )
    expect(r403.status).toBe(403)
    expect(await r403.json()).toMatchObject({
      error: { code: "forbidden", message: "Admins only." },
    })
    expect(r403.headers.getSetCookie().some((c) => c.startsWith("wos-session=sealed_fresh"))).toBe(
      true,
    )

    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      const r500 = await app.fetch(
        new Request("http://localhost/boom", {
          headers: { cookie: "wos-session=sealed_expired" },
        }),
      )
      expect(r500.status).toBe(500)
      const body = await r500.text()
      expect(body).not.toContain("secret db password")
      expect(
        r500.headers.getSetCookie().some((c) => c.startsWith("wos-session=sealed_fresh")),
      ).toBe(true)
      expect(logged).toHaveBeenCalledTimes(1)
    } finally {
      logged.mockRestore()
    }
  })

  test("autoRefresh skips session.refresh() on invalid_session_cookie", async () => {
    let refreshCalls = 0
    const client: WorkOSAuthenticator = {
      userManagement: {
        loadSealedSession() {
          return {
            async authenticate() {
              return { authenticated: false, reason: "invalid_session_cookie" } as never
            },
            async refresh() {
              refreshCalls++
              return { authenticated: false, reason: "invalid_session_cookie" } as never
            },
          } as never
        },
      },
    }

    const app = new Hyper()
      .use(workosAuth(client, { cookiePassword: PASSWORD, autoRefresh: true }))
      .use(requireSession())
      .get("/me", () => ({ ok: true }))

    const res = await app.fetch(
      new Request("http://localhost/me", { headers: { cookie: "wos-session=garbage" } }),
    )
    expect(res.status).toBe(401)
    expect(refreshCalls).toBe(0)
  })

  test("workosWebhook verifies real WorkOS HMAC signatures over raw bytes and supports secret rotation", async () => {
    const workos = new WorkOS("sk_test_12345678901234567890", { clientId: "client_123" })
    const secretA = "whsec_workos_primary_secret_123456"
    const secretB = "whsec_workos_rotated_secret_654321"
    const seen: Array<{ id: string; userId: string }> = []

    const app = new Hyper().use(
      workosWebhook(workos, {
        secret: [secretA, secretB],
        on: {
          "user.created"(event, { id }) {
            seen.push({ id, userId: event.data.id })
          },
        },
      }),
    )

    const payloadObj = {
      id: "event_01",
      event: "user.created",
      created_at: "2026-12-23T10:00:00.000Z",
      data: {
        object: "user",
        id: "user_99",
        email: "ada@acme.test",
        first_name: "Ada",
        last_name: "Lovelace",
        email_verified: true,
        profile_picture_url: null,
        last_sign_in_at: null,
        external_id: null,
        metadata: {},
        locale: null,
        created_at: "2026-12-23T10:00:00.000Z",
        updated_at: "2026-12-23T10:00:00.000Z",
      },
    }
    const rawBody = JSON.stringify(payloadObj)
    const ts = Date.now()
    const hash = await workos.webhooks.computeSignature(ts, rawBody, secretB)
    const sigHeader = `t=${ts}, v1=${hash}`

    const ok = await app.fetch(
      new Request("http://localhost/webhooks/workos", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "workos-signature": sigHeader,
        },
        body: rawBody,
      }),
    )
    expect(ok.status).toBe(200)
    expect(seen).toEqual([{ id: "event_01", userId: "user_99" }])

    // Tampered body -> 401
    const tampered = await app.fetch(
      new Request("http://localhost/webhooks/workos", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "workos-signature": sigHeader,
        },
        body: rawBody.replace("user_99", "user_evil"),
      }),
    )
    expect(tampered.status).toBe(401)

    // Boot validation for short secret
    expect(() => workosWebhook(workos, { secret: "short", on: {} })).toThrow(TypeError)
  })
})
