import { describe, expect, test } from "bun:test"
import { Hyper, app, group, problemJson, route, tagMiddleware } from "@hyper/core"
import {
  type SchemaConverter,
  DEFAULT_SCALAR_CDN_URL,
  generate,
  isStandardSchema,
  openapiHandlers,
  scalarHtml,
  swaggerHtml,
} from "../index.ts"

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

  test("openapiHandlers returns json spec + Scalar API Reference html docs by default", async () => {
    const { spec, docs } = openapiHandlers(a, { title: "T" })
    const r1 = spec(new Request("http://local/openapi.json"))
    expect(r1.headers.get("content-type")).toContain("application/json")
    const j = (await r1.json()) as { openapi: string }
    expect(j.openapi).toBe("3.1.0")
    const r2 = docs(new Request("http://local/docs"))
    expect(r2.headers.get("content-type")).toContain("text/html")
    const html = await r2.text()
    expect(html).toContain(DEFAULT_SCALAR_CDN_URL)
    expect(html).toContain("createApiReference")
    expect(html).toContain('"/openapi.json"')
    expect(html).toContain("<title>T</title>")
    expect(html).not.toContain("swagger-ui")
  })

  test("openapiHandlers supports Scalar customization and opt-in Swagger UI", async () => {
    const scalar = openapiHandlers(a, {
      title: "Acme API",
      specUrl: "/api/openapi.json",
      theme: "kepler",
      layout: "classic",
      darkMode: true,
      proxyUrl: "https://proxy.scalar.com",
      nonce: "r4nd0m",
      scalar: { hideModels: true },
    })
    const scalarDoc = await scalar.docs(new Request("http://local/docs")).text()
    expect(scalarDoc).toContain('<meta property="csp-nonce" content="r4nd0m" />')
    expect(scalarDoc).toContain('<script type="module" nonce="r4nd0m">')
    expect(scalarDoc).toContain('"url":"/api/openapi.json"')
    expect(scalarDoc).toContain('"theme":"kepler"')
    expect(scalarDoc).toContain('"layout":"classic"')
    expect(scalarDoc).toContain('"darkMode":true')
    expect(scalarDoc).toContain('"proxyUrl":"https://proxy.scalar.com"')
    expect(scalarDoc).toContain('"hideModels":true')

    const swagger = openapiHandlers(a, {
      title: "Legacy Docs",
      specUrl: "/api/openapi.json",
      ui: "swagger",
      nonce: "r4nd0m",
    })
    const swaggerDoc = await swagger.docs(new Request("http://local/docs")).text()
    expect(swaggerDoc).toContain("swagger-ui")
    expect(swaggerDoc).toContain("<title>Legacy Docs</title>")
    expect(swaggerDoc).toContain('"/api/openapi.json"')
    expect(swaggerDoc).toContain('<style nonce="r4nd0m">')
    expect(swaggerDoc).toContain('<script nonce="r4nd0m">')
    expect(swaggerHtml({ title: "Standalone" })).toContain("swagger-ui")
    expect(swaggerHtml({ nonce: 'abc" onload="evil()' })).toContain(
      '<script nonce="abc&quot; onload=&quot;evil()">',
    )
    expect(swaggerHtml({ nonce: 'abc" onload="evil()' })).toContain(
      '<style nonce="abc&quot; onload=&quot;evil()">',
    )
  })

  test("scalarHtml escapes HTML/script breakouts and preserves custom scalar sources", () => {
    const unsafe = scalarHtml({
      title: '<script>alert("xss")</script>',
      specUrl: '/openapi.json"</script><script>evil()</script>',
      cdnUrl: "https://cdn.example.com/scalar.js",
      nonce: 'abc" onload="evil()',
    })
    expect(unsafe).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;")
    expect(unsafe).not.toContain("</script><script>evil()")
    expect(unsafe).toContain("\\u003c/script\\u003e")
    expect(unsafe).toContain('nonce="abc&quot; onload=&quot;evil()"')
    expect(unsafe).toContain("https://cdn.example.com/scalar.js")

    const multi = scalarHtml({
      scalar: { sources: [{ title: "V1", url: "/v1/openapi.json" }] },
    })
    expect(multi).toContain('"sources":[{"title":"V1","url":"/v1/openapi.json"}]')
    expect(multi).not.toContain('"url":"/openapi.json"')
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

describe("declared responses", () => {
  const schema = (input: object, output?: object) => ({
    "~standard": {
      version: 1 as const,
      vendor: "t",
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: () => input, ...(output && { output: () => output }) },
    },
  })
  const doc = (r: Parameters<typeof app>[0]) => generate(app(r))

  test("replace the default 200, with the output side of the schema", () => {
    const out = doc({
      routes: [
        route
          .post("/users")
          .responses({
            201: schema({ type: "string" }, { type: "object", required: ["id"] }),
            202: schema({ type: "string" }),
          })
          .throws({ 409: schema({ type: "object" }) })
          .handle(() => ({ id: "1" })),
      ],
    })
    const responses = out.paths["/users"]!.post!.responses
    expect(Object.keys(responses)).toEqual(["201", "202", "409"])
    expect(responses["201"]!.content!["application/json"]!.schema).toEqual({
      type: "object",
      required: ["id"],
    })
    // Without an output side, the input side is the best description there is.
    expect(responses["202"]!.content!["application/json"]!.schema).toEqual({ type: "string" })
    expect(assertAllRefsResolve(out as never)).toBe(0)
  })

  test("carry the route's example, and routes without them keep 200", () => {
    const example = { name: "ok", output: { status: 201, body: { id: "1" } } }
    const out = doc({
      routes: [
        route
          .post("/a")
          .responses({ 201: schema({ type: "object" }) })
          .example(example as never)
          .handle(() => ({ id: "1" })),
        route.get("/b").handle(() => ({})),
      ],
    })
    expect(out.paths["/a"]!.post!.responses["201"]!.content!["application/json"]).toEqual({
      schema: { type: "object" },
      example: { id: "1" },
    })
    expect(out.paths["/b"]!.get!.responses).toEqual({ "200": { description: "success" } })
  })

  test("recursive response schemas resolve", () => {
    const tree = {
      type: "object",
      properties: { children: { type: "array", items: { $ref: "#" } } },
    }
    const out = doc({
      routes: [
        route
          .get("/tree")
          .responses({ 200: schema(tree) })
          .handle(() => ({})),
      ],
    })
    expect(assertAllRefsResolve(out as never)).toBeGreaterThan(0)
  })

  test("auto-detects securitySchemes, respects meta.auth: false and meta.security, and merges config schemes", () => {
    const jwtMw = tagMiddleware(({ next }) => next(), "@hyper/auth-jwt")
    const keyMw = tagMiddleware(({ next }) => next(), "@hyper/api-key")
    const csrfMw = tagMiddleware(({ next }) => next(), "@hyper/session:csrf")

    const built = new Hyper()
      .get("/private", { use: [jwtMw] }, () => ({ ok: true }))
      .post("/webhook", { use: [keyMw, csrfMw] }, () => ({ ok: true }))
      .get("/public", { use: [jwtMw], meta: { auth: false } }, () => ({ ok: true }))
      .get("/custom", { meta: { security: [{ oauth2: ["read:items"] }] } }, () => ({ ok: true }))
      .build()

    const out = generate(built, {
      tags: [{ name: "core", description: "Core endpoints" }],
      securitySchemes: {
        oauth2: {
          type: "oauth2",
          flows: { clientCredentials: { tokenUrl: "https://auth.example.com/token", scopes: {} } },
        },
      },
      includeDefaultErrors: true,
    })

    expect(out.tags).toEqual([{ name: "core", description: "Core endpoints" }])
    expect(out.components?.securitySchemes).toMatchObject({
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      apiKeyAuth: { type: "apiKey", in: "header", name: "x-api-key" },
      oauth2: { type: "oauth2" },
    })
    expect(out.paths["/private"]!.get!.security).toEqual([{ bearerAuth: [] }])
    expect(out.paths["/private"]!.get!.responses["401"]?.description).toBe("Unauthorized")
    expect(out.paths["/webhook"]!.post!.responses["403"]?.description).toBe("Forbidden")
    expect(out.paths["/public"]!.get!.security).toEqual([])
    expect(out.paths["/public"]!.get!.responses["401"]).toBeUndefined()
    expect(out.paths["/custom"]!.get!.security).toEqual([{ oauth2: ["read:items"] }])
    expect(out.components?.schemas?.HyperError).toBeDefined()
    expect(assertAllRefsResolve(out as never)).toBeGreaterThan(0)
  })

  test("includeDefaultErrors honors app-level and per-route validationErrorStatus", () => {
    const body = schema({
      type: "object",
      properties: { email: { type: "string" } },
      required: ["email"],
    })
    const built = new Hyper({ validationErrorStatus: 422 })
      .post("/users", { body }, () => ({ ok: true }))
      .post("/legacy", { body, meta: { validationErrorStatus: 400 } }, () => ({ ok: true }))
      .build()

    const out = generate(built, { includeDefaultErrors: true })
    expect(out.paths["/users"]!.post!.responses["422"]?.description).toBe("Unprocessable Content")
    expect(out.paths["/users"]!.post!.responses["400"]).toBeUndefined()
    expect(out.paths["/legacy"]!.post!.responses["400"]?.description).toBe("Bad Request")
    expect(out.paths["/legacy"]!.post!.responses["422"]).toBeUndefined()
  })

  test("detects problemJson() formatter and emits application/problem+json + ProblemDetails schema", () => {
    const built = new Hyper({ formatError: problemJson() })
      .post(
        "/items",
        {
          body: schema({
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"],
          }),
          throws: {
            409: schema(
              { type: "string" },
              { type: "object", properties: { code: { const: "dup" } }, required: ["code"] },
            ),
          },
        },
        () => ({ id: "1" }),
      )
      .build()

    const out = generate(built)
    expect(out.components?.schemas?.ProblemDetails).toBeDefined()
    const res400 = out.paths["/items"]!.post!.responses["400"]!
    expect(res400.description).toBe("Bad Request")
    expect(res400.content?.["application/problem+json"]?.schema).toEqual({
      $ref: "#/components/schemas/ProblemDetails",
    })
    // throws uses output side and application/problem+json media type
    const res409 = out.paths["/items"]!.post!.responses["409"]!
    expect(res409.description).toBe("Conflict")
    expect(res409.content?.["application/problem+json"]?.schema).toEqual({
      type: "object",
      properties: { code: { const: "dup" } },
      required: ["code"],
    })
    expect(assertAllRefsResolve(out as never)).toBeGreaterThan(0)
  })

  test("detects multipart/form-data for binary schemas, merges overlapping throws with anyOf, omits 204 content, handles wildcards & composed guards & status-targeted examples", () => {
    const uploadSchema = schema({
      type: "object",
      properties: {
        avatar: { type: "string", format: "binary" },
        caption: { type: "string" },
      },
      required: ["avatar"],
    })
    const q1 = schema({
      type: "object",
      properties: { tenant: { type: "string" } },
      required: ["tenant"],
    })
    const q2 = schema({ type: "object", properties: { page: { type: "number" } } })

    const g = group("/v1")
      .guard({ query: q1 })
      .get("/files/*", { query: q2 }, () => ({ ok: true }))

    const built = new Hyper()
      .use(g)
      .post("/upload", { body: uploadSchema }, () => ({ ok: true }))
      .post(
        "/form",
        {
          body: schema({ type: "object", properties: { a: { type: "string" } } }),
          meta: { contentType: "application/x-www-form-urlencoded" },
        },
        () => ({ ok: true }),
      )
      .delete(
        "/items/:id",
        {
          responses: {
            204: schema({ type: "null" }),
            404: schema({ type: "object", properties: { kind: { const: "a" } } }),
          },
          throws: {
            404: schema({ type: "object", properties: { kind: { const: "b" } } }),
          },
          meta: {
            examples: [
              { name: "missing_a", output: { status: 404, body: { kind: "a" } } },
              { name: "missing_b", output: { status: 404, body: { kind: "b" } } },
            ],
          },
        },
        () => null,
      )
      .build()

    const out = generate(built)
    // Multipart binary detection
    expect(out.paths["/upload"]!.post!.requestBody!.content["multipart/form-data"]).toBeDefined()
    expect(out.paths["/upload"]!.post!.requestBody!.content["application/json"]).toBeUndefined()
    // Explicit contentType override
    expect(
      out.paths["/form"]!.post!.requestBody!.content["application/x-www-form-urlencoded"],
    ).toBeDefined()
    // Wildcard path + composed guard query params
    const filesOp = out.paths["/v1/files/{wildcard}"]!.get!
    expect(filesOp.parameters).toEqual([
      { name: "wildcard", in: "path", required: true, schema: { type: "string" } },
      { name: "tenant", in: "query", required: true, schema: { type: "string" } },
      { name: "page", in: "query", required: false, schema: { type: "number" } },
    ])
    // 204 omits content, 404 merges responses + throws via anyOf, multiple examples target 404
    const delOp = out.paths["/items/{id}"]!.delete!
    expect(delOp.responses["204"]).toEqual({ description: "No Content" })
    expect(delOp.responses["404"]!.description).toBe("Not Found")
    expect(delOp.responses["404"]!.content!["application/json"]!.schema).toEqual({
      anyOf: [
        { type: "object", properties: { kind: { const: "a" } } },
        { type: "object", properties: { kind: { const: "b" } } },
      ],
    })
    expect(delOp.responses["404"]!.content!["application/json"]!.examples).toEqual({
      missing_a: { value: { kind: "a" } },
      missing_b: { value: { kind: "b" } },
    })
  })
})
