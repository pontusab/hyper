import { describe, expect, test } from "bun:test"
import { app, route } from "@hyper/core"
import { type SchemaConverter, generate, isStandardSchema, openapiHandlers } from "../index.ts"

/** Resolve every `$ref` JSON Pointer inside an OpenAPI document and assert it exists. */
function assertAllRefsResolve(doc: Record<string, unknown>): number {
  let count = 0
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (!node || typeof node !== "object") return
    const rec = node as Record<string, unknown>
    expect("$schema" in rec).toBe(false)
    if (typeof rec.$ref === "string") {
      count++
      expect(rec.$ref.startsWith("#/")).toBe(true)
      const parts = rec.$ref
        .slice(2)
        .split("/")
        .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))
      let cur: unknown = doc
      for (const part of parts) {
        expect(cur && typeof cur === "object" && part in (cur as Record<string, unknown>)).toBe(
          true,
        )
        cur = (cur as Record<string, unknown>)[part]
      }
      expect(cur).toBeDefined()
    }
    for (const v of Object.values(rec)) visit(v)
  }
  visit(doc)
  return count
}

describe("@hyper/openapi", () => {
  const bodySchema = {
    "~standard": {
      version: 1 as const,
      vendor: "t",
      validate: (v: unknown) => ({ value: v as { name: string } }),
    },
  }
  const errSchema = {
    "~standard": {
      version: 1 as const,
      vendor: "t",
      validate: (v: unknown) => ({ value: v }),
    },
  }

  const hello = route
    .get("/hello/:name")
    .meta({ name: "hello", tags: ["greet"] })
    .handle(() => "hi")
  const create = route
    .post("/things")
    .body(bodySchema as never)
    .throws({ 404: errSchema as never })
    .example({
      name: "ada",
      input: { body: { name: "ada" } },
      output: { status: 201, body: { id: 1 } },
    })
    .version("v2")
    .handle(() => ({ id: 1 }))
  const gone = route
    .get("/gone")
    .deprecated({ sunset: "2026-12-31" })
    .handle(() => "bye")
  const internal = route
    .get("/__internal")
    .meta({ internal: true })
    .handle(() => "x")

  const a = app({ routes: [hello, create, gone, internal] })

  test("generates 3.1 doc with operationId, params, deprecated", () => {
    const doc = generate(a, { title: "T", version: "1.0.0" })
    expect(doc.openapi).toBe("3.1.0")
    expect(doc.info.title).toBe("T")
    expect(doc.paths["/hello/{name}"]?.get?.operationId).toBe("hello")
    expect(doc.paths["/hello/{name}"]?.get?.parameters?.[0]?.name).toBe("name")
    expect(doc.paths["/gone"]?.get?.deprecated).toBe(true)
    expect(doc.paths["/gone"]?.get?.["x-sunset"]).toBe("2026-12-31")
  })

  test("skips internal routes", () => {
    const doc = generate(a)
    expect(doc.paths["/__internal"]).toBeUndefined()
  })

  test("projects .throws() into responses and version into x-version", () => {
    const doc = generate(a)
    expect(doc.paths["/things"]?.post?.responses["404"]).toBeDefined()
    expect(doc.paths["/things"]?.post?.["x-version"]).toBe("v2")
    // body examples
    expect(
      doc.paths["/things"]?.post?.requestBody?.content["application/json"]?.examples?.ada,
    ).toEqual({ value: { name: "ada" } })
  })

  test("openapiHandlers returns json spec + html docs", async () => {
    const { spec, docs } = openapiHandlers(a, { title: "T" })
    const r1 = spec(new Request("http://local/openapi.json"))
    expect(r1.headers.get("content-type")).toContain("application/json")
    const j = (await r1.json()) as { openapi: string }
    expect(j.openapi).toBe("3.1.0")
    const r2 = docs(new Request("http://local/docs"))
    expect(r2.headers.get("content-type")).toContain("text/html")
    const html = await r2.text()
    expect(html).toContain("swagger-ui")
  })

  test("supports OpenAPI 3.1.1 / 3.2.0, summary/description, params/headers, and Standard JSON Schema v1", () => {
    const stdParams = {
      "~standard": {
        version: 1 as const,
        vendor: "std-test",
        validate: (v: unknown) => ({ value: v as { id: string } }),
        jsonSchema: {
          input: () => ({
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object",
            properties: { id: { type: "string", format: "uuid" } },
            required: ["id"],
          }),
        },
      },
    }
    const stdHeaders = {
      "~standard": {
        version: 1 as const,
        vendor: "std-test",
        validate: (v: unknown) => ({ value: v as { "x-trace": string } }),
        jsonSchema: {
          input: () => ({
            type: "object",
            properties: { "x-trace": { type: "string" } },
            required: ["x-trace"],
          }),
        },
      },
    }

    const r = route
      .get("/items/:id")
      .params(stdParams as never)
      .headers(stdHeaders as never)
      .meta({ name: "items.get", summary: "Fetch item", description: "Returns a single item." })
      .handle(() => "ok")

    const built = app({ routes: [r] })
    const doc32 = generate(built, { title: "Latest", version: "2.0.0", openapiVersion: "3.2.0" })
    expect(doc32.openapi).toBe("3.2.0")
    expect(doc32.jsonSchemaDialect).toBe("https://json-schema.org/draft/2020-12/schema")

    const op = doc32.paths["/items/{id}"]?.get
    expect(op?.summary).toBe("Fetch item")
    expect(op?.description).toBe("Returns a single item.")
    expect(op?.parameters).toEqual([
      { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } },
      { name: "x-trace", in: "header", required: true, schema: { type: "string" } },
    ])
  })

  test("hoists $defs, handles colliding names, mutually recursive defs, and root # self-refs", () => {
    const makeStd = (schema: Record<string, unknown>) => ({
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate: (v: unknown) => ({ value: v }),
        jsonSchema: { input: () => schema },
      },
    })

    // Two routes with colliding `$defs.Node` names (different shapes) + a third identical to route 2
    const nodeA = makeStd({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $ref: "#/$defs/Node",
      $defs: {
        Node: {
          type: "object",
          properties: {
            a: { type: "string" },
            children: { type: "array", items: { $ref: "#/$defs/Node" } },
          },
          required: ["a"],
        },
      },
    })
    const nodeB = makeStd({
      $ref: "#/$defs/Node",
      $defs: {
        Node: {
          type: "object",
          properties: { b: { type: "number" } },
          required: ["b"],
        },
      },
    })
    const nodeBDup = makeStd({
      $ref: "#/$defs/Node",
      $defs: {
        Node: {
          type: "object",
          properties: { b: { type: "number" } },
          required: ["b"],
        },
      },
    })

    // Mutually recursive defs + sub-path pointer
    const mutual = makeStd({
      $ref: "#/$defs/Alpha",
      $defs: {
        Alpha: {
          type: "object",
          properties: {
            beta: { $ref: "#/$defs/Beta" },
            betaLabel: { $ref: "#/$defs/Beta/properties/label" },
          },
        },
        Beta: {
          type: "object",
          properties: {
            label: { type: "string" },
            alpha: { $ref: "#/$defs/Alpha" },
          },
        },
      },
    })

    // Zod v4-style root self-reference (`$ref: "#"`)
    const selfRef1 = makeStd({
      type: "object",
      properties: {
        name: { type: "string" },
        sub: { type: "array", items: { $ref: "#" } },
      },
      required: ["name"],
    })
    const selfRefDup = makeStd({
      type: "object",
      properties: {
        name: { type: "string" },
        sub: { type: "array", items: { $ref: "#" } },
      },
      required: ["name"],
    })

    const built = app({
      routes: [
        route
          .post("/a")
          .meta({ name: "createA" })
          .body(nodeA as never)
          .handle(() => "ok"),
        route
          .post("/b")
          .meta({ name: "createB" })
          .body(nodeB as never)
          .handle(() => "ok"),
        route
          .post("/b2")
          .meta({ name: "createB2" })
          .body(nodeBDup as never)
          .handle(() => "ok"),
        route
          .post("/mutual")
          .meta({ name: "mutual" })
          .body(mutual as never)
          .handle(() => "ok"),
        route
          .post("/cat")
          .meta({ name: "createCat" })
          .body(selfRef1 as never)
          .handle(() => "ok"),
        route
          .post("/cat2")
          .meta({ name: "createCat2" })
          .body(selfRefDup as never)
          .handle(() => "ok"),
      ],
    })

    const doc = generate(built, { title: "Complex", version: "1.0.0", openapiVersion: "3.2.0" })
    const refCount = assertAllRefsResolve(doc as unknown as Record<string, unknown>)
    expect(refCount).toBeGreaterThanOrEqual(8)

    const refA = doc.paths["/a"]?.post?.requestBody?.content["application/json"]?.schema.$ref
    const refB = doc.paths["/b"]?.post?.requestBody?.content["application/json"]?.schema.$ref
    const refB2 = doc.paths["/b2"]?.post?.requestBody?.content["application/json"]?.schema.$ref
    expect(refA).toBe("#/components/schemas/Node")
    expect(refB).toBe("#/components/schemas/Node_2")
    expect(refB2).toBe("#/components/schemas/Node_2")

    const catRef = doc.paths["/cat"]?.post?.requestBody?.content["application/json"]?.schema.$ref
    const cat2Ref = doc.paths["/cat2"]?.post?.requestBody?.content["application/json"]?.schema.$ref
    expect(catRef).toBe("#/components/schemas/createCat_Body")
    expect(cat2Ref).toBe("#/components/schemas/createCat_Body")
    expect(JSON.stringify(doc)).not.toContain('"$ref":"#"')
    expect(JSON.stringify(doc)).not.toContain("#/$defs/")
  })

  test("handles callable Standard Schemas (ArkType-style) and hostile/throwing converters safely", () => {
    const fnSchema = Object.assign((v: unknown) => v, {
      "~standard": {
        version: 1 as const,
        vendor: "arktype-like",
        validate: (v: unknown) => ({ value: v }),
        jsonSchema: {
          input: () => ({
            type: "object",
            properties: { q: { type: "string" } },
            required: ["q"],
          }),
        },
      },
    })
    expect(isStandardSchema(fnSchema)).toBe(true)

    const brokenConverter: SchemaConverter = {
      name: "broken",
      canHandle: (s) => s === "bad-null",
      toJsonSchema: () => null as unknown as Record<string, unknown>,
    }
    const throwingStd = {
      "~standard": {
        version: 1 as const,
        vendor: "throws",
        validate: (v: unknown) => ({ value: v }),
        jsonSchema: {
          input: () => {
            throw new Error("boom")
          },
        },
      },
    }

    const built = app({
      routes: [
        route
          .get("/search")
          .query(fnSchema as never)
          .handle(() => "ok"),
        route
          .post("/broken")
          .body("bad-null" as never)
          .throws({ 400: throwingStd as never })
          .handle(() => "ok"),
      ],
    })
    const doc = generate(built, { converters: [brokenConverter], openapiVersion: "3.2.0" })
    expect(doc.paths["/search"]?.get?.parameters).toEqual([
      { name: "q", in: "query", required: true, schema: { type: "string" } },
    ])
    expect(doc.paths["/broken"]?.post?.requestBody?.content["application/json"]?.schema).toEqual({
      type: "object",
    })
    expect(
      doc.paths["/broken"]?.post?.responses["400"]?.content?.["application/json"]?.schema,
    ).toEqual({
      type: "object",
    })
  })

  test("pressure test: 500 routes with nested schemas & $defs resolve cleanly and quickly", () => {
    const routes = Array.from({ length: 500 }, (_, i) => {
      const schema = {
        "~standard": {
          version: 1 as const,
          vendor: "stress",
          validate: (v: unknown) => ({ value: v }),
          jsonSchema: {
            input: () => ({
              $schema: "https://json-schema.org/draft/2020-12/schema",
              $ref: "#/$defs/Item",
              $defs: {
                Item: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    bucket: { const: i % 10 },
                    parent: { $ref: "#/$defs/Item" },
                  },
                  required: ["id"],
                },
              },
            }),
          },
        },
      }
      return route
        .post(`/r/${i}/:id`)
        .meta({ name: `op_${i}`, summary: `Op ${i}` })
        .body(schema as never)
        .handle(() => "ok")
    })
    const built = app({ routes })
    const t0 = performance.now()
    const doc = generate(built, { title: "Stress", version: "1.0.0", openapiVersion: "3.2.0" })
    const elapsed = performance.now() - t0

    expect(Object.keys(doc.paths).length).toBe(500)
    // 500 routes with 10 distinct recursive buckets deduplicate to exactly 10 component schemas
    expect(Object.keys(doc.components?.schemas ?? {}).length).toBe(10)
    const refs = assertAllRefsResolve(doc as unknown as Record<string, unknown>)
    expect(refs).toBeGreaterThanOrEqual(500)
    expect(elapsed).toBeLessThan(2000)
  })
})
