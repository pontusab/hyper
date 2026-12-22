import { describe, expect, test } from "bun:test"
import { assertResponse, call } from "@hyper/testing"
import { createTestApp } from "./helpers.ts"

describe("operations, observability & OpenAPI", () => {
  test("serves /livez, /readyz, and /healthz probes", async () => {
    const { app } = createTestApp()

    const livez = await call(app, "GET", "/livez")
    await assertResponse(livez).hasStatus(200)

    const readyz = await call(app, "GET", "/readyz")
    await assertResponse(readyz).hasStatus(200)

    const healthz = await call(app, "GET", "/healthz")
    await assertResponse(healthz).hasStatus(200)
    const report = (await healthz.json()) as {
      status: string
      checks: { store: { status: string; details: { projects: number } } }
    }
    expect(report.status).toBe("ok")
    expect(report.checks.store.status).toBe("pass")
    expect(report.checks.store.details.projects).toBe(1)
  })

  test("attaches x-request-id, Server-Timing, security headers, and CORS allow-list", async () => {
    const { app } = createTestApp()

    const res = await call(app, "GET", "/", {
      headers: {
        origin: "http://localhost:3000",
        "x-request-id": "req-smoke-42",
      },
    })
    await assertResponse(res).hasStatus(200)
    expect(res.headers.get("x-request-id")).toBe("req-smoke-42")
    expect(res.headers.get("server-timing")).toContain("total;dur=")
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:3000")

    // Disallowed origin does not receive ACAO
    const denied = await call(app, "GET", "/", {
      headers: { origin: "https://evil.example" },
    })
    expect(denied.headers.get("access-control-allow-origin")).toBeNull()
  })

  test("projects OpenAPI 3.1 spec with Valibot schemas and renders /docs", async () => {
    const { app } = createTestApp()

    const specRes = await call(app, "GET", "/openapi.json")
    await assertResponse(specRes).hasStatus(200)
    const spec = (await specRes.json()) as {
      openapi: string
      info: { title: string }
      paths: Record<string, Record<string, unknown>>
    }
    expect(spec.openapi).toMatch(/^3\.1/)
    expect(spec.info.title).toBe("Hyper Workspace API")
    expect(spec.paths["/api/v1/auth/login"]?.post).toBeDefined()
    expect(spec.paths["/api/v1/projects"]?.get).toBeDefined()
    expect(spec.paths["/api/v1/projects/{projectId}/issues"]?.post).toBeDefined()
    expect(spec.paths["/api/v1/activity/stream"]?.get).toBeDefined()

    const docsRes = await call(app, "GET", "/docs")
    await assertResponse(docsRes).hasStatus(200)
    expect(docsRes.headers.get("content-type")).toContain("text/html")
  })
})
