import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { api } from "../src/app.ts"
import { AuthService, IdGenerator, TaskRepo } from "../src/services.ts"

/** Deterministic test Layer — swaps IDs and starts with a fresh seeded store. */
function makeTestLayer() {
  let seq = 1
  const TestIdGenerator = Layer.succeed(IdGenerator, {
    nextId: () => Effect.sync(() => `tsk_test_${seq++}`),
  })

  return Layer.mergeAll(
    AuthService.layer,
    TestIdGenerator,
    TaskRepo.test([
      {
        id: "tsk_1",
        title: "Write docs",
        priority: "medium",
        status: "open",
        ownerId: "u_ada",
        createdAt: "2026-06-01T00:00:00.000Z",
      },
    ]).pipe(Layer.provide(TestIdGenerator)),
  )
}

const memberHeaders = {
  authorization: "Bearer demo-member",
  "content-type": "application/json",
}
const adminHeaders = {
  authorization: "Bearer demo-admin",
  "content-type": "application/json",
}

describe("example-effect — Task API", () => {
  test("GET /health uses static fast path and GET /stats runs direct TaskRepo.use Effect", async () => {
    const app = api.withLayer(makeTestLayer())

    const health = await app.fetch(new Request("http://local/health"))
    expect(health.status).toBe(200)
    expect(await health.text()).toBe("OK")

    const stats = await app.fetch(new Request("http://local/stats"))
    expect(stats.status).toBe(200)
    expect(await stats.json()).toEqual({ total: 1, open: 1, done: 0 })

    await app.dispose?.()
  })

  test("full CRUD flow with deterministic IDs, auth middleware, and typed error mapping", async () => {
    const app = api.withLayer(makeTestLayer())

    // 401 when unauthenticated
    const unauth = await app.fetch(
      new Request("http://local/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Unauthorized task" }),
      }),
    )
    expect(unauth.status).toBe(401)
    expect((await unauth.json()).error.code).toBe("unauthorized")

    // 400 Effect Schema validation failure
    const invalid = await app.fetch(
      new Request("http://local/tasks", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ title: "", priority: "urgent" }),
      }),
    )
    expect(invalid.status).toBe(400)

    // 201 create with deterministic ID from TestIdGenerator + Effect DateTime.now
    const createdRes = await app.fetch(
      new Request("http://local/tasks", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ title: "Ship Effect example", priority: "high" }),
      }),
    )
    expect(createdRes.status).toBe(201)
    const createdTask = await createdRes.json()
    expect(createdTask).toMatchObject({
      id: "tsk_test_1",
      title: "Ship Effect example",
      priority: "high",
      status: "open",
      ownerId: "u_ada",
    })
    expect(typeof createdTask.createdAt).toBe("string")

    // 409 DuplicateTask mapped via .catchTags()
    const dupRes = await app.fetch(
      new Request("http://local/tasks", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ title: "ship effect example" }),
      }),
    )
    expect(dupRes.status).toBe(409)
    expect((await dupRes.json()).error.code).toBe("duplicate_task")

    // Query filtering with Effect Schema
    const filtered = await app.fetch(new Request("http://local/tasks?priority=high"))
    expect(filtered.status).toBe(200)
    const filteredBody = await filtered.json()
    expect(filteredBody.items).toHaveLength(1)
    expect(filteredBody.items[0].id).toBe("tsk_test_1")

    // PATCH owner check succeeds for owner
    const patched = await app.fetch(
      new Request("http://local/tasks/tsk_test_1", {
        method: "PATCH",
        headers: memberHeaders,
        body: JSON.stringify({ status: "done" }),
      }),
    )
    expect(patched.status).toBe(200)
    expect((await patched.json()).status).toBe("done")

    // 403 ForbiddenAction when member tries to DELETE (admin-only)
    const forbidden = await app.fetch(
      new Request("http://local/tasks/tsk_test_1", {
        method: "DELETE",
        headers: memberHeaders,
      }),
    )
    expect(forbidden.status).toBe(403)
    expect((await forbidden.json()).error.code).toBe("forbidden_action")

    // 200 DELETE as admin
    const deleted = await app.fetch(
      new Request("http://local/tasks/tsk_test_1", {
        method: "DELETE",
        headers: adminHeaders,
      }),
    )
    expect(deleted.status).toBe(200)
    expect(await deleted.json()).toEqual({ deleted: "tsk_test_1" })

    // 404 TaskNotFound after deletion
    const missing = await app.fetch(new Request("http://local/tasks/tsk_test_1"))
    expect(missing.status).toBe(404)
    expect((await missing.json()).error.code).toBe("task_not_found")

    await app.dispose?.()
  })

  test("GET /tasks/events streams live SSE events from PubSub and cleans up on cancel", async () => {
    const app = api.withLayer(makeTestLayer())

    const sseRes = await app.fetch(new Request("http://local/tasks/events"))
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream")

    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()

    const createRes = await app.fetch(
      new Request("http://local/tasks", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ title: "Realtime SSE task", priority: "low" }),
      }),
    )
    expect(createRes.status).toBe(201)

    const { value } = await reader.read()
    const chunk = decoder.decode(value)
    expect(chunk).toContain("event: task.created")
    expect(chunk).toContain("Realtime SSE task")

    await reader.cancel()
    await app.dispose?.()
  })

  test("GET /openapi.json projects Effect Schemas to OpenAPI 3.2", async () => {
    const res = await api.fetch(new Request("http://local/openapi.json"))
    expect(res.status).toBe(200)
    const doc = (await res.json()) as {
      openapi: string
      jsonSchemaDialect?: string
      paths: Record<string, Record<string, unknown>>
    }
    expect(doc.openapi).toBe("3.2.0")
    expect(doc.jsonSchemaDialect).toBe("https://json-schema.org/draft/2020-12/schema")
    expect(doc.paths["/tasks"]).toBeDefined()
    expect(doc.paths["/tasks/{id}"]).toBeDefined()
  })
})
