import { describe, expect, test } from "bun:test"
import { assertResponse, call } from "@hyper/testing"
import { createTestApp, loginAs } from "./helpers.ts"

describe("auth routes", () => {
  test("registers a new member, issues a Bearer token, and serves /me", async () => {
    const { app } = createTestApp()

    const regRes = await call(app, "POST", "/api/v1/auth/register", {
      json: {
        email: "linus@acme.dev",
        name: "Linus Torvalds",
        password: "super-secret-password",
      },
    })
    expect(regRes.status).toBe(201)
    const regBody = (await regRes.json()) as {
      user: { id: string; email: string; role: string; passwordHash?: string }
      accessToken: string
      tokenType: string
    }
    expect(regBody.user.email).toBe("linus@acme.dev")
    expect(regBody.user.role).toBe("member")
    expect(regBody.user.passwordHash).toBeUndefined()
    expect(regBody.tokenType).toBe("Bearer")

    const meRes = await call(app, "GET", "/api/v1/auth/me", {
      auth: `Bearer ${regBody.accessToken}`,
    })
    await assertResponse(meRes).hasStatus(200)
    const meBody = (await meRes.json()) as { user: { id: string; email: string } }
    expect(meBody.user.id).toBe(regBody.user.id)
    expect(meBody.user.email).toBe("linus@acme.dev")
  })

  test("rejects duplicate registration with structured 409 HyperError", async () => {
    const { app } = createTestApp()

    const res = await call(app, "POST", "/api/v1/auth/register", {
      json: {
        email: "ada@acme.dev",
        name: "Duplicate Ada",
        password: "password123!",
      },
    })
    expect(res.status).toBe(409)
    const body = (await res.json()) as {
      error: { code: string; why: string; fix: string }
    }
    expect(body.error.code).toBe("email_already_registered")
    expect(body.error.why).toContain("unique")
    expect(body.error.fix).toContain("/api/v1/auth/login")
  })

  test("rejects invalid login credentials with 401", async () => {
    const { app } = createTestApp()

    const res = await call(app, "POST", "/api/v1/auth/login", {
      json: { email: "ada@acme.dev", password: "wrong-password" },
    })
    expect(res.status).toBe(401)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe("invalid_credentials")
  })

  test("rejects unauthenticated requests to /me", async () => {
    const { app } = createTestApp()
    const res = await call(app, "GET", "/api/v1/auth/me")
    await assertResponse(res).hasStatus(401)
  })

  test("auto-rate-limits auth endpoints via authRateLimitPlugin", async () => {
    const { app } = createTestApp({ config: { authRateLimit: 2 } })

    const r1 = await call(app, "POST", "/api/v1/auth/login", {
      json: { email: "ada@acme.dev", password: "password123!" },
    })
    const r2 = await call(app, "POST", "/api/v1/auth/login", {
      json: { email: "ada@acme.dev", password: "bad" },
    })
    const r3 = await call(app, "POST", "/api/v1/auth/login", {
      json: { email: "ada@acme.dev", password: "bad" },
    })

    expect(r1.status).toBe(200)
    expect(r1.headers.get("ratelimit-limit")).toBe("2")
    expect(r1.headers.get("ratelimit-remaining")).toBe("1")
    expect(r2.status).toBe(401)
    expect(r3.status).toBe(429)
    const body = (await r3.json()) as { error: { code: string } }
    expect(body.error.code).toBe("rate_limit_exceeded")
  })

  test("seeded admin and member can log in", async () => {
    const { app } = createTestApp()
    const admin = await loginAs(app, "ada@acme.dev")
    const member = await loginAs(app, "grace@acme.dev")
    expect(admin.userId).toStartWith("usr_")
    expect(member.userId).toStartWith("usr_")
  })
})
