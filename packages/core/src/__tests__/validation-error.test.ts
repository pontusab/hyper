import { describe, expect, spyOn, test } from "bun:test"
import {
  Hyper,
  HyperError,
  STRICT_SECURITY,
  SchemaValidationError,
  type StandardSchemaV1,
  problemJson,
} from "../index.ts"

const stringField = (key: string): StandardSchemaV1<unknown, Record<string, string>> => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate(input) {
      if (
        typeof input === "object" &&
        input !== null &&
        typeof (input as Record<string, unknown>)[key] === "string" &&
        ((input as Record<string, unknown>)[key] as string).length > 0
      ) {
        return { value: input as Record<string, string> }
      }
      return {
        issues: [
          {
            message: `Invalid ${key}: received ${JSON.stringify((input as Record<string, unknown>)?.[key])}`,
            path: [key],
          },
        ],
      }
    },
  },
})

describe("#79 — validationErrorStatus and pre-onError onValidationError", () => {
  test("returns configured app-level validationErrorStatus (422) across params, query, headers, and body with per-route meta override", async () => {
    const app = new Hyper({ validationErrorStatus: 422 })
      .get("/items/:id", { params: stringField("id") }, ({ params }) => ({ id: params.id }))
      .get("/search", { query: stringField("q") }, ({ query }) => ({ q: query.q }))
      .get("/hdr", { headers: stringField("x-tenant") }, ({ headers }) => ({
        tenant: headers["x-tenant"],
      }))
      .post("/users", { body: stringField("email") }, ({ body }) => ({ email: body.email }))
      .post(
        "/legacy",
        { body: stringField("email"), meta: { validationErrorStatus: 400 } },
        ({ body }) => ({ email: body.email }),
      )

    const badQuery = await app.fetch(new Request("http://localhost/search"))
    expect(badQuery.status).toBe(422)
    expect(await badQuery.json()).toMatchObject({
      error: { status: 422, code: "validation_failed" },
    })

    const badHeader = await app.fetch(new Request("http://localhost/hdr"))
    expect(badHeader.status).toBe(422)

    const badBody = await app.fetch(
      new Request("http://localhost/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: 123 }),
      }),
    )
    expect(badBody.status).toBe(422)
    expect(await badBody.json()).toMatchObject({
      error: { status: 422, code: "validation_failed" },
    })

    const legacyBadBody = await app.fetch(
      new Request("http://localhost/legacy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: 123 }),
      }),
    )
    expect(legacyBadBody.status).toBe(400)
    expect(await legacyBadBody.json()).toMatchObject({
      error: { status: 400, code: "validation_failed" },
    })

    // RFC 9110: malformed syntax & prototype pollution remain 400 Bad Request even when validationErrorStatus is 422.
    const badJson = await app.fetch(
      new Request("http://localhost/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      }),
    )
    expect(badJson.status).toBe(400)
    expect(await badJson.json()).toMatchObject({ error: { code: "invalid_json" } })

    const proto = await app.fetch(
      new Request("http://localhost/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"__proto__":{"polluted":true},"email":"a@b.com"}',
      }),
    )
    expect(proto.status).toBe(400)
    expect(await proto.json()).toMatchObject({ error: { code: "prototype_pollution_rejected" } })
  })

  test("rejects non-4xx validationErrorStatus at startup and fails closed on sub-app config", () => {
    for (const bad of [200, 399, 500, 422.5, Number.NaN]) {
      expect(() => new Hyper({ validationErrorStatus: bad }).get("/", "ok").build()).toThrow(
        RangeError,
      )
      expect(() =>
        new Hyper()
          .post("/", { body: stringField("a"), meta: { validationErrorStatus: bad } }, () => "ok")
          .build(),
      ).toThrow(RangeError)
    }

    const subStatus = new Hyper({ validationErrorStatus: 422 }).get("/x", "ok")
    expect(() => new Hyper().use("/sub", subStatus)).toThrow(/validationErrorStatus/)

    const subHook = new Hyper({ onValidationError: () => undefined }).get("/x", "ok")
    expect(() => new Hyper().use("/sub", subHook)).toThrow(/onValidationError/)

    // Per-route meta.validationErrorStatus on a mounted sub-app route is allowed.
    const subRouteOverride = new Hyper().post(
      "/x",
      { body: stringField("name"), meta: { validationErrorStatus: 422 } },
      ({ body }) => body,
    )
    const root = new Hyper().use("/sub", subRouteOverride)
    expect(() => root.build()).not.toThrow()
  })

  test("onValidationError returning HyperError runs before request.onError, sanitizes logs, and composes with formatError + headers", async () => {
    const events: string[] = []
    const observedErrors: unknown[] = []

    const app = new Hyper({
      security: STRICT_SECURITY,
      validationErrorStatus: 422,
      formatError: problemJson({ typeBase: "https://api.example.com/errors" }),
      onValidationError({ error, route }) {
        events.push(`onValidationError:${route.path}`)
        if (error instanceof SchemaValidationError) {
          // Strip raw input values from issue messages before request.onError sees them.
          return new HyperError({
            status: error.status,
            code: "invalid_input",
            message: "One or more fields are invalid.",
            details: { fields: error.issues.map((i) => i.path?.join(".") ?? "") },
          })
        }
        return undefined
      },
    })
      .use({
        name: "observer",
        request: {
          onError({ error }) {
            events.push("onError")
            observedErrors.push(error)
          },
          onResponse({ res }) {
            events.push("onResponse")
            res.headers.set("access-control-allow-origin", "*")
          },
        },
      })
      .post(
        "/signup",
        {
          body: stringField("email"),
          meta: { headers: { "cache-control": "no-store" } },
        },
        ({ body }) => body,
      )

    const res = await app.fetch(
      new Request("http://localhost/signup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "super-secret-pii-value" }),
      }),
    )
    expect(res.status).toBe(200)

    const bad = await app.fetch(
      new Request("http://localhost/signup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "" }),
      }),
    )
    expect(bad.status).toBe(422)
    expect(bad.headers.get("content-type")).toContain("application/problem+json")
    expect(bad.headers.get("cache-control")).toBe("no-store")
    expect(bad.headers.get("x-content-type-options")).toBe("nosniff")
    expect(bad.headers.get("access-control-allow-origin")).toBe("*")
    expect(await bad.json()).toMatchObject({
      type: "https://api.example.com/errors/invalid_input",
      status: 422,
      title: "One or more fields are invalid.",
      details: { fields: ["email"] },
    })
    expect(events).toEqual(["onResponse", "onValidationError:/signup", "onError", "onResponse"])
    expect(observedErrors).toHaveLength(1)
    expect(observedErrors[0]).toBeInstanceOf(HyperError)
    expect((observedErrors[0] as HyperError).code).toBe("invalid_input")
    expect((observedErrors[0] as HyperError).message).not.toContain("received")
  })

  test("onValidationError returning Response (sync or async) preserves security/route/onResponse headers and passes sanitized HyperError to onError", async () => {
    const observed: unknown[] = []
    const app = new Hyper({
      security: STRICT_SECURITY,
      async onValidationError({ error }) {
        if (error instanceof SchemaValidationError) {
          return Response.json(
            { ok: false, invalidFields: error.issues.map((i) => i.path) },
            { status: 422 },
          )
        }
        return Response.json({ ok: false, parseError: error.code }, { status: 400 })
      },
    })
      .use({
        name: "observer",
        request: {
          onError({ error }) {
            observed.push(error)
          },
          onResponse({ res }) {
            res.headers.set("x-cors", "yes")
          },
        },
      })
      .post(
        "/orders",
        {
          body: stringField("sku"),
          meta: { headers: { "x-route": "orders" } },
        },
        ({ body }) => body,
      )
      .get("/boom", () => {
        throw new HyperError({ status: 409, code: "conflict", message: "Already exists" })
      })

    const badSchema = await app.fetch(
      new Request("http://localhost/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sku: "" }),
      }),
    )
    expect(badSchema.status).toBe(422)
    expect(badSchema.headers.get("x-route")).toBe("orders")
    expect(badSchema.headers.get("x-content-type-options")).toBe("nosniff")
    expect(badSchema.headers.get("x-cors")).toBe("yes")
    expect(await badSchema.json()).toEqual({ ok: false, invalidFields: [["sku"]] })
    expect(observed[0]).toBeInstanceOf(HyperError)
    expect((observed[0] as HyperError).status).toBe(422)
    expect((observed[0] as HyperError).message).toBe("Request failed validation.")

    const badJson = await app.fetch(
      new Request("http://localhost/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
    )
    expect(badJson.status).toBe(400)
    expect(await badJson.json()).toEqual({ ok: false, parseError: "invalid_json" })

    // Normal handler HyperErrors must NOT trigger onValidationError.
    const conflict = await app.fetch(new Request("http://localhost/boom"))
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: { code: "conflict" } })
  })

  test("onValidationError fails closed when it throws or returns undefined", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      const throwingApp = new Hyper({
        validationErrorStatus: 422,
        onValidationError() {
          throw new Error("internal secret failure")
        },
      }).post("/items", { body: stringField("name") }, ({ body }) => body)

      const res = await throwingApp.fetch(
        new Request("http://localhost/items", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "" }),
        }),
      )
      expect(res.status).toBe(422)
      const body = await res.text()
      expect(body).not.toContain("internal secret failure")
      expect(JSON.parse(body)).toMatchObject({ error: { status: 422, code: "validation_failed" } })
    } finally {
      logged.mockRestore()
    }
  })

  test("Bun.serve native routes match app.fetch() parity for validationErrorStatus and onValidationError", async () => {
    const app1 = new Hyper({ validationErrorStatus: 422 }).post(
      "/items",
      { body: stringField("name") },
      ({ body }) => body,
    )
    const app2 = new Hyper({
      validationErrorStatus: 422,
      onValidationError({ error }) {
        return new HyperError({
          status: error instanceof SchemaValidationError ? error.status : error.status,
          code: "custom_validation",
          message: "Sanitized.",
        })
      },
    }).post("/items", { body: stringField("name") }, ({ body }) => body)

    const b1 = app1.build()
    const b2 = app2.build()
    const s1 = Bun.serve({ port: 0, routes: b1.routes, fetch: b1.fetch })
    const s2 = Bun.serve({ port: 0, routes: b2.routes, fetch: b2.fetch })
    try {
      const r1 = await fetch(`http://127.0.0.1:${s1.port}/items`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "" }),
      })
      expect(r1.status).toBe(422)
      expect(await r1.json()).toMatchObject({ error: { status: 422, code: "validation_failed" } })

      const r2 = await fetch(`http://127.0.0.1:${s2.port}/items`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "" }),
      })
      expect(r2.status).toBe(422)
      expect(await r2.json()).toMatchObject({
        error: { status: 422, code: "custom_validation", message: "Sanitized." },
      })
    } finally {
      s1.stop(true)
      s2.stop(true)
    }
  })
})
