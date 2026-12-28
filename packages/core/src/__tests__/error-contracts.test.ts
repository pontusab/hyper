/**
 * Compile-time and runtime tests for end-to-end error contracts:
 * `.throws()`, `GroupGuardOptions.throws`, `TypedMiddleware<Errs>`,
 * `unwrapComposedSchemas()`, and `validateResponses()` checking declared throws.
 */

import { describe, expect, test } from "bun:test"
import { expectTypeOf } from "expect-type"
import {
  Hyper,
  HyperError,
  type HyperErrorPayload,
  type InferRouterOutputs,
  type StandardSchemaV1,
  type TypedMiddleware,
  type TypedResponse,
  group,
  notFound,
  ok,
  route,
  tagMiddleware,
  unwrapComposedSchemas,
  validateResponses,
} from "../index.ts"

function makeSchema<T>(
  parse: (value: unknown) => T | { readonly issues: readonly { readonly message: string }[] },
): StandardSchemaV1<T, T> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate(value: unknown) {
        const res = parse(value)
        if (
          typeof res === "object" &&
          res !== null &&
          "issues" in res &&
          Array.isArray((res as { issues?: unknown }).issues)
        ) {
          return res as { readonly issues: readonly { readonly message: string }[] }
        }
        return { value: res as T }
      },
    },
  }
}

const NotFoundSchema = makeSchema<{ readonly code: "not_found"; readonly id: string }>((v) => {
  if (typeof v !== "object" || v === null) return { issues: [{ message: "expected object" }] }
  const rec = v as Record<string, unknown>
  if (rec.code !== "not_found" || typeof rec.id !== "string") {
    return { issues: [{ message: "invalid not_found payload" }] }
  }
  // Strip extra keys (just like Zod/Valibot default object schemas).
  return { code: "not_found", id: rec.id }
})

const ConflictSchema = makeSchema<{ readonly code: "conflict"; readonly field: string }>((v) => {
  if (typeof v !== "object" || v === null) return { issues: [{ message: "expected object" }] }
  const rec = v as Record<string, unknown>
  if (rec.code !== "conflict" || typeof rec.field !== "string") {
    return { issues: [{ message: "invalid conflict payload" }] }
  }
  return { code: "conflict", field: rec.field }
})

const ForbiddenSchema = makeSchema<{ readonly code: "forbidden" }>((v) => {
  if (typeof v !== "object" || v === null || (v as Record<string, unknown>).code !== "forbidden") {
    return { issues: [{ message: "invalid forbidden payload" }] }
  }
  return { code: "forbidden" }
})

const QueryASchema = makeSchema<{ readonly a: string }>((v) => {
  const rec = v as Record<string, unknown>
  if (typeof rec?.a !== "string") return { issues: [{ message: "a required" }] }
  return { a: rec.a }
})

const QueryBSchema = makeSchema<{ readonly b: string }>((v) => {
  const rec = v as Record<string, unknown>
  if (typeof rec?.b !== "string") return { issues: [{ message: "b required" }] }
  return { b: rec.b }
})

function fakeAuthMw(): TypedMiddleware<
  TypedResponse<401, HyperErrorPayload<401, "unauthenticated">>
> {
  return tagMiddleware(async ({ req, next }) => {
    if (!req.headers.get("authorization")) {
      throw new HyperError({ status: 401, code: "unauthenticated", message: "Sign in." })
    }
    return next()
  }, "@hyper/auth")
}

function fakeScopeMw(): TypedMiddleware<
  TypedResponse<403, HyperErrorPayload<403, "insufficient_scope">>
> {
  return tagMiddleware(async ({ next }) => next(), "@hyper/api-key")
}

describe("error contracts (types + runtime)", () => {
  test("route.throws() and Hyper verb opts propagate into InferRouterOutputs", () => {
    const standalone = route
      .get("/items/:id")
      .throws({ 404: NotFoundSchema })
      .use(fakeAuthMw())
      .handle(({ params }) => ok({ id: params.id }))

    const app = new Hyper().use(standalone).post(
      "/items",
      {
        throws: { 409: ConflictSchema },
        use: [fakeScopeMw()],
      },
      () => ({ created: true }),
    )

    type Outputs = InferRouterOutputs<typeof app>
    type GetOut = Outputs["/items/:id"]["GET"]
    type PostOut = Outputs["/items"]["POST"]

    expectTypeOf<GetOut>().toEqualTypeOf<
      | TypedResponse<200, { id: string }>
      | TypedResponse<404, { readonly code: "not_found"; readonly id: string }>
      | TypedResponse<401, HyperErrorPayload<401, "unauthenticated">>
    >()

    expectTypeOf<PostOut>().toEqualTypeOf<
      | { created: boolean }
      | TypedResponse<409, { readonly code: "conflict"; readonly field: string }>
      | TypedResponse<403, HyperErrorPayload<403, "insufficient_scope">>
    >()
    expect(app.build().routeList.length).toBe(2)
  })

  test("app.use(typedMw) propagates middleware errors to downstream routes and mounted sub-apps", () => {
    const sub = new Hyper().get("/secret", () => ({ secret: 42 }))

    const app = new Hyper()
      .use(fakeAuthMw())
      .get("/me", () => ({ ok: true }))
      .use("/sub", sub)

    type Outputs = InferRouterOutputs<typeof app>

    expectTypeOf<Outputs["/me"]["GET"]>().toEqualTypeOf<
      { ok: boolean } | TypedResponse<401, HyperErrorPayload<401, "unauthenticated">>
    >()

    expectTypeOf<Outputs["/sub/secret"]["GET"]>().toEqualTypeOf<
      { secret: number } | TypedResponse<401, HyperErrorPayload<401, "unauthenticated">>
    >()
    expect(app.build().routeList.length).toBe(2)
  })

  test("group().guard({ throws, use }) propagates errors at type and runtime levels", async () => {
    const api = group("/admin")
      .guard({
        throws: { 403: ForbiddenSchema },
        use: [fakeAuthMw()],
      })
      .get("/stats", () => ({ total: 5 }))
      .get("/items/:id", { throws: { 404: NotFoundSchema } }, ({ params }) => ({ id: params.id }))
      .get("/ping", "pong")

    const app = new Hyper().use(api)

    type Outputs = InferRouterOutputs<typeof app>

    expectTypeOf<Outputs["/admin/stats"]["GET"]>().toEqualTypeOf<
      | { total: number }
      | TypedResponse<403, { readonly code: "forbidden" }>
      | TypedResponse<401, HyperErrorPayload<401, "unauthenticated">>
    >()

    expectTypeOf<Outputs["/admin/items/:id"]["GET"]>().toEqualTypeOf<
      | { id: string }
      | TypedResponse<403, { readonly code: "forbidden" }>
      | TypedResponse<401, HyperErrorPayload<401, "unauthenticated">>
      | TypedResponse<404, { readonly code: "not_found"; readonly id: string }>
    >()

    // Runtime: route throws should merge guard throws under route throws
    const routes = app.build().routeList
    const itemRoute = routes.find((r) => r.path === "/admin/items/:id")!
    expect(itemRoute.throws?.[403]).toBe(ForbiddenSchema)
    expect(itemRoute.throws?.[404]).toBe(NotFoundSchema)

    // Runtime: auth middleware still enforces 401 on static route inside guard
    const unauth = await app.fetch(new Request("http://localhost/admin/ping"))
    expect(unauth.status).toBe(401)

    const authed = await app.fetch(
      new Request("http://localhost/admin/ping", {
        headers: { authorization: "Bearer ok" },
      }),
    )
    expect(authed.status).toBe(200)
    expect(await authed.text()).toBe("pong")
  })

  test("unwrapComposedSchemas() extracts underlying guard + route schemas", () => {
    const g = group("/v1")
      .guard({ query: QueryASchema })
      .get("/search", { query: QueryBSchema }, () => ({ ok: true }))

    const built = new Hyper().use(g).build()
    const searchRoute = built.routeList.find((r) => r.path === "/v1/search")!
    expect(searchRoute.query).toBeDefined()
    const parts = unwrapComposedSchemas(searchRoute.query!)
    expect(parts).toEqual([QueryASchema, QueryBSchema])
  })

  test("validateResponses() validates returned 4xx JSON responses against .throws()", async () => {
    const app = new Hyper()
      .use(validateResponses())
      .get("/valid-err", { throws: { 404: NotFoundSchema } }, () =>
        notFound({ code: "not_found", id: "42", secretLeak: "drop-me" } as {
          readonly code: "not_found"
          readonly id: string
        }),
      )
      .get("/invalid-err", { throws: { 404: NotFoundSchema } }, () =>
        notFound({ code: "wrong" } as unknown as {
          readonly code: "not_found"
          readonly id: string
        }),
      )
      .get("/thrown-err", { throws: { 404: NotFoundSchema } }, () => {
        throw new HyperError({ status: 404, code: "not_found", message: "Missing item." })
      })

    // Valid returned 404 is validated and extra keys stripped
    const validRes = await app.fetch(new Request("http://localhost/valid-err"))
    expect(validRes.status).toBe(404)
    expect(await validRes.json()).toEqual({ code: "not_found", id: "42" })

    // Invalid returned 404 fails closed with 500
    const origError = console.error
    console.error = () => {}
    try {
      const badRes = await app.fetch(new Request("http://localhost/invalid-err"))
      expect(badRes.status).toBe(500)
    } finally {
      console.error = origError
    }

    // Thrown HyperError bypasses validateResponses() and uses Hyper's standard envelope
    const thrownRes = await app.fetch(new Request("http://localhost/thrown-err"))
    expect(thrownRes.status).toBe(404)
    const thrownBody = (await thrownRes.json()) as { error: { code: string; message: string } }
    expect(thrownBody.error.code).toBe("not_found")
    expect(thrownBody.error.message).toBe("Missing item.")
  })
})
