import { describe, expect, test } from "bun:test"
import { assertResponse, call } from "@hyper/testing"
import { createTestApp, loginAs } from "./helpers.ts"

describe("project routes", () => {
  test("lists seeded projects and returns stats for a project", async () => {
    const { app } = createTestApp()
    const admin = await loginAs(app, "ada@acme.dev")

    const listRes = await call(app, "GET", "/api/v1/projects", { auth: admin.token })
    await assertResponse(listRes).hasStatus(200)
    const listBody = (await listRes.json()) as {
      items: Array<{ id: string; slug: string }>
      total: number
    }
    expect(listBody.total).toBe(1)
    expect(listBody.items[0]?.slug).toBe("core-api")

    const projectId = listBody.items[0]!.id
    const detailRes = await call(app, "GET", `/api/v1/projects/${projectId}`, {
      auth: admin.token,
    })
    await assertResponse(detailRes).hasStatus(200)
    const detail = (await detailRes.json()) as {
      project: { id: string }
      stats: { total: number; byStatus: { open: number } }
    }
    expect(detail.project.id).toBe(projectId)
    expect(detail.stats.total).toBe(2)
    expect(detail.stats.byStatus.open).toBe(2)
  })

  test("creates a project idempotently when Idempotency-Key is supplied", async () => {
    const { app } = createTestApp()
    const admin = await loginAs(app, "ada@acme.dev")
    const payload = {
      slug: "billing-service",
      name: "Billing Service",
      description: "Invoices, subscriptions, and payouts.",
    }

    const first = await call(app, "POST", "/api/v1/projects", {
      auth: admin.token,
      headers: { "idempotency-key": "create-billing-1" },
      json: payload,
    })
    expect(first.status).toBe(201)
    expect(first.headers.get("idempotent-replayed")).toBeNull()
    const firstBody = (await first.json()) as { id: string; slug: string }

    // Retry with identical Idempotency-Key replays the cached 201 instead of 409 conflict
    const replay = await call(app, "POST", "/api/v1/projects", {
      auth: admin.token,
      headers: { "idempotency-key": "create-billing-1" },
      json: payload,
    })
    expect(replay.status).toBe(201)
    expect(replay.headers.get("idempotent-replayed")).toBe("true")
    const replayBody = (await replay.json()) as { id: string; slug: string }
    expect(replayBody.id).toBe(firstBody.id)
  })

  test("enforces project membership and admin RBAC", async () => {
    const { app } = createTestApp()
    const admin = await loginAs(app, "ada@acme.dev")
    const member = await loginAs(app, "grace@acme.dev")

    // Admin creates a private project that Grace is not a member of
    const createRes = await call(app, "POST", "/api/v1/projects", {
      auth: admin.token,
      json: { slug: "secret-ops", name: "Secret Ops" },
    })
    expect(createRes.status).toBe(201)
    const secretProject = (await createRes.json()) as { id: string }

    // Grace cannot view it
    const denied = await call(app, "GET", `/api/v1/projects/${secretProject.id}`, {
      auth: member.token,
    })
    expect(denied.status).toBe(403)

    // Grace cannot call admin-only addMember
    const forbidden = await call(app, "POST", `/api/v1/projects/${secretProject.id}/members`, {
      auth: member.token,
      json: { userId: member.userId },
    })
    expect(forbidden.status).toBe(403)

    // Admin adds Grace to the project
    const added = await call(app, "POST", `/api/v1/projects/${secretProject.id}/members`, {
      auth: admin.token,
      json: { userId: member.userId },
    })
    expect(added.status).toBe(200)

    // Grace can now view the project, but still cannot archive it (not owner/admin)
    const allowed = await call(app, "GET", `/api/v1/projects/${secretProject.id}`, {
      auth: member.token,
    })
    expect(allowed.status).toBe(200)

    const archiveDenied = await call(app, "PATCH", `/api/v1/projects/${secretProject.id}`, {
      auth: member.token,
      json: { archived: true },
    })
    expect(archiveDenied.status).toBe(403)

    // Admin archives it cleanly
    const archived = await call(app, "PATCH", `/api/v1/projects/${secretProject.id}`, {
      auth: admin.token,
      json: { archived: true },
    })
    expect(archived.status).toBe(200)
    expect(((await archived.json()) as { archived: boolean }).archived).toBe(true)
  })

  test("validates slugs with Valibot and rejects malformed input", async () => {
    const { app } = createTestApp()
    const admin = await loginAs(app, "ada@acme.dev")

    const res = await call(app, "POST", "/api/v1/projects", {
      auth: admin.token,
      json: { slug: "INVALID SLUG!!", name: "Bad Project" },
    })
    expect(res.status).toBe(400)
  })
})
