import { describe, expect, test } from "bun:test"
import {
  Hyper,
  app,
  created,
  invoke,
  notFound,
  ok,
  route,
  toClientManifest,
  toMCPManifest,
  toOpenAPI,
} from "../index.ts"

describe("projection", () => {
  const health = route
    .get("/health")
    .meta({ name: "health" })
    .handle(() => ok({ ok: true }))
  const list = route
    .get("/users")
    .meta({ name: "listUsers", tags: ["users"], mcp: { description: "List users" } })
    .handle(() => ok([]))
  const create = route
    .post("/users")
    .meta({ name: "createUser" })
    .handle(() => created({ id: "u1" }))
  const hidden = route
    .get("/admin/internal")
    .meta({ internal: true })
    .handle(() => notFound({}))
  const a = app({ routes: [health, list, create, hidden] })

  test("toClientManifest returns the route graph (sans internal)", () => {
    const m = toClientManifest(a)
    expect(m.version).toBe("1.0")
    expect(m.routes.map((r) => r.path)).toEqual(["/health", "/users", "/users"])
    expect(m.routes.some((r) => r.path === "/admin/internal")).toBe(false)
  })

  test("toOpenAPI produces OpenAPI 3.1 / 3.2 with path template conversion", () => {
    const withParam = route
      .get("/users/:id")
      .meta({ name: "getUser", summary: "Get user", description: "Fetch user by id." })
      .handle(() => ok({ id: "u1" }))
    const b = app({ routes: [withParam] })
    const doc = toOpenAPI(b, { title: "Test", version: "1.0.0" })
    expect(doc.openapi).toBe("3.1.0")
    expect(doc.info.title).toBe("Test")
    expect(doc.paths["/users/{id}"]).toBeDefined()
    expect(doc.paths["/users/{id}"]!.get?.operationId).toBe("getUser")
    expect(doc.paths["/users/{id}"]!.get?.summary).toBe("Get user")
    expect(doc.paths["/users/{id}"]!.get?.description).toBe("Fetch user by id.")
    expect(doc.paths["/users/{id}"]!.get?.parameters).toEqual([
      { name: "id", in: "path", required: true },
    ])

    const doc32 = toOpenAPI(b, { title: "Test", version: "2.0.0", openapiVersion: "3.2.0" })
    expect(doc32.openapi).toBe("3.2.0")
    expect(doc32.jsonSchemaDialect).toBe("https://json-schema.org/draft/2020-12/schema")
  })

  test("toMCPManifest only exports meta.mcp routes", () => {
    const m = toMCPManifest(a)
    expect(m.tools.map((t) => t.name)).toEqual(["listUsers"])
    expect(m.tools[0]!.description).toBe("List users")
  })

  test("invoke() shares the HTTP pipeline", async () => {
    const echo = route.post("/echo").handle(() => ok({ ok: true }))
    const b = app({ routes: [echo] })
    const r = await invoke(b, { method: "POST", path: "/echo", body: { a: 1 } })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ ok: true })
  })

  test("invoke() returns {status,data,headers} on 404", async () => {
    const r = await invoke(a, { method: "GET", path: "/nope" })
    expect(r.status).toBe(404)
  })
})

describe("declared responses", () => {
  const schema = (json: object) =>
    ({
      "~standard": {
        version: 1,
        vendor: "fake",
        validate: (value: unknown) => ({ value }),
        jsonSchema: { input: () => ({ type: "string" }), output: () => json },
      },
    }) as never

  test("reach the manifests with their output schema, from options and the builder", () => {
    const user = { type: "object", properties: { id: { type: "string" } } }
    const a = new Hyper()
      .post("/a", { responses: { 201: schema(user) } }, () => created({ id: "1" }))
      .use(
        route
          .post("/b")
          .responses({ 200: schema(user) })
          .responses({ 202: schema({}) })
          .handle(() => ok({ id: "1" })),
      )
    const [ra, rb] = toClientManifest(a).routes
    expect(ra!.responses?.["201"]?.jsonSchema).toEqual(user)
    expect(Object.keys(rb!.responses ?? {})).toEqual(["200", "202"])
    expect(Object.keys(toOpenAPI(a).paths["/a"]!.post!.responses)).toEqual(["201"])
  })

  test("manifest options work before build() too", () => {
    const body = {
      "~standard": { version: 1, vendor: "x", validate: (value: unknown) => ({ value }) },
    }
    const converters = [
      { canHandle: () => true, toJsonSchema: () => ({ type: "number" }) },
    ] as never
    const a = new Hyper().post(
      "/",
      { body: body as never, meta: { mcp: { description: "d" } } },
      () => ok({}),
    )
    expect(toClientManifest(a, { converters }).routes[0]!.body?.jsonSchema).toEqual({
      type: "number",
    })
    expect(JSON.stringify(toMCPManifest(a, { converters }))).toContain('"number"')
  })
})
