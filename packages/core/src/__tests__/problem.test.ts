import { describe, expect, test } from "bun:test"
import { Hyper, type StandardSchemaV1, createError, problem, problemJson } from "../index.ts"

const orderBodySchema: StandardSchemaV1<{ amount: number }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate(value) {
      if (
        value &&
        typeof value === "object" &&
        typeof (value as { amount?: unknown }).amount === "number"
      ) {
        return { value: { amount: (value as { amount: number }).amount } }
      }
      return { issues: [{ message: "amount must be a number", path: ["amount"] }] }
    },
  },
}

describe("formatError & RFC 9457 problemJson()", () => {
  const buildApp = () =>
    new Hyper({
      security: { headers: true, rejectMethodOverride: true },
      formatError: problemJson({ typeBase: "https://api.example.com/errors" }),
    })
      .get("/orders/:id", ({ params }) => {
        if (params.id === "missing") {
          throw createError({
            status: 404,
            code: "order_not_found",
            message: "Order not found",
            why: "No order matches that ID.",
            fix: "Check the order ID and try again.",
          })
        }
        return { id: params.id }
      })
      .post("/orders", { body: orderBodySchema }, ({ body }) => ({ amount: body.amount }))
      .get("/boom", () => {
        throw new Error("postgres://secret-password@db/prod")
      })
      .get("/direct", () =>
        problem(409, {
          type: "https://api.example.com/errors/email-taken",
          detail: "That email is already registered.",
          extensions: { field: "email" },
          headers: { "x-custom": "1" },
        }),
      )

  test("formats thrown HyperError, validation failure, 404, 405, method-override, and 500 as application/problem+json", async () => {
    const app = buildApp()

    // Thrown HyperError (query string stripped from instance!)
    const missing = await app.fetch(new Request("http://local/orders/missing?token=secret"))
    expect(missing.status).toBe(404)
    expect(missing.headers.get("content-type")).toBe("application/problem+json; charset=utf-8")
    expect(missing.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await missing.json()).toEqual({
      type: "https://api.example.com/errors/order_not_found",
      title: "Order not found",
      status: 404,
      detail: "No order matches that ID.",
      instance: "/orders/missing",
      code: "order_not_found",
      fix: "Check the order ID and try again.",
    })

    // Standard Schema validation error
    const invalid = await app.fetch(
      new Request("http://local/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount: "nope" }),
      }),
    )
    expect(invalid.status).toBe(400)
    expect(invalid.headers.get("content-type")).toBe("application/problem+json; charset=utf-8")
    const invalidBody = (await invalid.json()) as Record<string, unknown>
    expect(invalidBody.type).toBe("https://api.example.com/errors/validation_failed")
    expect(invalidBody.status).toBe(400)
    expect(invalidBody.instance).toBe("/orders")
    expect(invalidBody.details).toBeDefined()

    // Unmatched route 404
    const notFound = await app.fetch(new Request("http://local/nope"))
    expect(notFound.status).toBe(404)
    expect(notFound.headers.get("content-type")).toBe("application/problem+json; charset=utf-8")
    expect(await notFound.json()).toEqual({
      type: "https://api.example.com/errors/not_found",
      title: "No route for GET /nope",
      status: 404,
      instance: "/nope",
      code: "not_found",
    })

    // 405 preserves Allow header
    const wrongMethod = await app.fetch(new Request("http://local/orders", { method: "DELETE" }))
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get("content-type")).toBe("application/problem+json; charset=utf-8")
    expect(wrongMethod.headers.get("allow")).toContain("POST")

    // Method-override rejection
    const override = await app.fetch(
      new Request("http://local/orders", {
        method: "POST",
        headers: { "x-http-method-override": "DELETE" },
      }),
    )
    expect(override.status).toBe(400)
    expect(override.headers.get("content-type")).toBe("application/problem+json; charset=utf-8")
    expect(((await override.json()) as Record<string, unknown>).code).toBe(
      "method_override_rejected",
    )

    // Unhandled 500 never leaks raw Error.message
    const boom = await app.fetch(new Request("http://local/boom"))
    expect(boom.status).toBe(500)
    expect(boom.headers.get("content-type")).toBe("application/problem+json; charset=utf-8")
    const boomText = await boom.text()
    expect(boomText).not.toContain("secret-password")
    expect(JSON.parse(boomText)).toMatchObject({
      type: "https://api.example.com/errors/internal_error",
      title: "Internal Server Error",
      status: 500,
      instance: "/boom",
      code: "internal_error",
    })

    // Direct problem() return helper
    const direct = await app.fetch(new Request("http://local/direct"))
    expect(direct.status).toBe(409)
    expect(direct.headers.get("content-type")).toBe("application/problem+json; charset=utf-8")
    expect(direct.headers.get("x-custom")).toBe("1")
    expect(await direct.json()).toEqual({
      type: "https://api.example.com/errors/email-taken",
      title: "Conflict",
      status: 409,
      detail: "That email is already registered.",
      field: "email",
    })
  })

  test("defaults type to about:blank and supports includeInstance: false", async () => {
    const app = new Hyper({
      formatError: problemJson({ includeInstance: false }),
    }).get("/fail", () => {
      throw createError({ status: 422, code: "bad_input", message: "Invalid input" })
    })

    const res = await app.fetch(new Request("http://local/fail"))
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({
      type: "about:blank",
      title: "Invalid input",
      status: 422,
      code: "bad_input",
    })
  })

  test("custom formatError keeps security headers and fails closed if formatter throws", async () => {
    const app = new Hyper({
      security: { headers: true },
      formatError: (err) => {
        if (err.code === "explode_formatter") throw new Error("formatter_secret_crash")
        return Response.json({ custom: err.code }, { status: err.status })
      },
    })
      .get("/ok-err", () => {
        throw createError({ status: 400, code: "my_code", message: "bad" })
      })
      .get("/bad-fmt", () => {
        throw createError({ status: 400, code: "explode_formatter", message: "bad" })
      })

    const r1 = await app.fetch(new Request("http://local/ok-err"))
    expect(r1.status).toBe(400)
    expect(r1.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await r1.json()).toEqual({ custom: "my_code" })

    const r2 = await app.fetch(new Request("http://local/bad-fmt"))
    expect(r2.status).toBe(500)
    expect(await r2.text()).not.toContain("formatter_secret_crash")
  })

  test("mounted sub-app with formatError fails closed at mount time", () => {
    const sub = new Hyper({ formatError: problemJson() }).get("/x", () => ({ ok: true }))
    expect(() => new Hyper().use("/sub", sub)).toThrow(/formatError/)
  })

  test("parity between app.fetch() and .listen() for formatError", async () => {
    const app = buildApp()
    app.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const server = app.server!
      const base = `http://127.0.0.1:${server.port}`

      const [fErr, lErr] = await Promise.all([
        app.fetch(new Request(`${base}/orders/missing`)),
        fetch(`${base}/orders/missing`),
      ])
      expect(lErr.status).toBe(fErr.status)
      expect(lErr.headers.get("content-type")).toBe(fErr.headers.get("content-type"))
      expect(await lErr.json()).toEqual(await fErr.json())

      const [f404, l404] = await Promise.all([
        app.fetch(new Request(`${base}/unknown`)),
        fetch(`${base}/unknown`),
      ])
      expect(l404.status).toBe(404)
      expect(await l404.json()).toEqual(await f404.json())

      const [fVal, lVal] = await Promise.all([
        app.fetch(
          new Request(`${base}/orders`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ amount: "bad" }),
          }),
        ),
        fetch(`${base}/orders`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ amount: "bad" }),
        }),
      ])
      expect(lVal.status).toBe(400)
      expect(lVal.headers.get("content-type")).toBe("application/problem+json; charset=utf-8")
      expect(await lVal.json()).toEqual(await fVal.json())
    } finally {
      await app.close(false)
    }
  })
})
