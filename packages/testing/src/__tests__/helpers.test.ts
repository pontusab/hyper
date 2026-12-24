/** A test helper that hides a failure is worse than none. */
import { describe, expect, test } from "bun:test"
import { Hyper, createError, invoke, route } from "@hyper/core"
import * as v from "valibot"
import { fuzzRoute } from "../fuzz.ts"
import { asUser, call, captureEvents, snapshotManifest } from "../index.ts"
import { expectRoute } from "../types.ts"

test("asUser() signs in invoke()", async () => {
  const app = new Hyper().get("/me", ({ ctx }) => ({
    user: (ctx as { user?: { id: string } }).user?.id ?? null,
  }))
  const me = await invoke(app, { method: "GET", path: "/me", ctx: asUser("ann") as never })
  expect(me.data).toEqual({ user: "ann" })
})

test("captureEvents() sees every response, with the route's path", async () => {
  const base = new Hyper()
    .get("/users/:id", ({ params }) => {
      if (params.id === "0") throw createError({ status: 409, code: "taken", message: "taken" })
      return "ok"
    })
    .post("/users", { body: v.object({ name: v.string() }) }, () => "ok")
    .build()
  const { app, capture } = captureEvents(base)
  await call(app, "GET", "/users/1")
  await call(app, "GET", "/users/0")
  await call(app, "POST", "/users", { json: { name: 1 } })
  await call(app, "GET", "/nope")
  await call(app, "DELETE", "/users")
  const seen = capture.events.map((e) => `${e.method} ${e.path} ${e.status}`)
  expect(seen).toEqual([
    "GET /users/:id 200",
    "GET /users/:id 409",
    "POST /users 400",
    "GET /nope 404",
    "DELETE /users 405",
  ])
  capture.stop()
  await call(app, "GET", "/users/1")
  expect(capture.events).toHaveLength(5)
})

test("captureEvents() supports Symbol.dispose and Symbol.asyncDispose", async () => {
  const base = new Hyper().get("/ping", () => "pong").build()
  const syncRes = captureEvents(base)
  {
    using _c = syncRes.capture
    await call(syncRes.app, "GET", "/ping")
  }
  await call(syncRes.app, "GET", "/ping")
  expect(syncRes.capture.events).toHaveLength(1)

  const asyncRes = captureEvents(base)
  {
    await using _c = asyncRes.capture
    await call(asyncRes.app, "GET", "/ping")
  }
  await call(asyncRes.app, "GET", "/ping")
  expect(asyncRes.capture.events).toHaveLength(1)
})

test("expectRoute() checks __hyperRoute input and output with mutual type equality", () => {
  const r = route
    .post("/users")
    .body(v.object({ name: v.string() }))
    .handle(({ body }) => ({ id: "1", name: body.name }))

  const okInput: true = expectRoute(r).input.toEqualTypeOf<{
    params: unknown
    query: unknown
    body: { name: string }
    headers: unknown
  }>()
  const okOutput: true = expectRoute(r).output.toEqualTypeOf<{ id: string; name: string }>()
  expect(okInput).toBe(true)
  expect(okOutput).toBe(true)

  // @ts-expect-error widened output type must not satisfy mutual equality
  const widenedOutput: true = expectRoute(r).output.toEqualTypeOf<{ id: string }>()
  // @ts-expect-error unknown must not satisfy mutual equality
  const unknownOutput: true = expectRoute(r).output.toEqualTypeOf<unknown>()
  // @ts-expect-error widened input must not satisfy mutual equality
  const widenedInput: true = expectRoute(r).input.toEqualTypeOf<unknown>()
  void [widenedOutput, unknownOutput, widenedInput]
})

describe("snapshotManifest()", () => {
  const snapshot = (body: v.GenericSchema) =>
    JSON.stringify(snapshotManifest(new Hyper().post("/users", { body }, () => "ok").build()))
  const base = snapshot(v.object({ name: v.string() }))

  test("changes with a schema that can't describe itself", () => {
    expect(snapshot(v.object({ name: v.string() }))).toBe(base)
    expect(snapshot(v.object({ fullName: v.string() }))).not.toBe(base)
    expect(snapshot(v.object({ name: v.number() }))).not.toBe(base)
    expect(snapshot(v.object({ name: v.pipe(v.string(), v.minLength(3)) }))).not.toBe(base)
    expect(snapshot(v.object({ name: v.pipe(v.string(), v.regex(/a/)) }))).not.toBe(base)
  })

  test("uses converters when given", () => {
    const app = new Hyper().post("/users", { body: v.object({ a: v.string() }) }, () => "ok")
    const converter = {
      canHandle: () => true,
      toJsonSchema: () => ({ type: "object", title: "T" }),
    }
    const snap = snapshotManifest(app.build(), { converters: [converter] })
    expect(snap.schemas).toBeUndefined()
    expect(JSON.stringify(snap.client)).toContain('"title":"T"')
  })

  test("handles a schema that contains itself", () => {
    const node: Record<string, unknown> = { kind: "schema", type: "object" }
    node.entries = { child: node }
    expect(() => snapshot(Object.assign(node, v.object({ a: v.string() })))).not.toThrow()
  })
})

describe("fuzzRoute()", () => {
  test("a healthy GET route passes", async () => {
    const app = new Hyper().get("/users/:id", () => "ok").build()
    const report = await fuzzRoute(app, "GET /users/:id")
    expect(report.failed).toEqual([])
    expect(report.passed.length).toBeGreaterThan(3)
  })

  test("a route that crashes is reported, for GET and POST", async () => {
    const crash = () => {
      throw createError({ status: 500, code: "x", message: "x" })
    }
    const app = new Hyper().get("/", crash).post("/", crash).build()
    expect((await fuzzRoute(app, "GET /")).ok).toBe(false)
    expect((await fuzzRoute(app, "POST /")).ok).toBe(false)
  })

  test("reports disabled security guards instead of passing on 200", async () => {
    const app = new Hyper({
      security: { rejectMethodOverride: false, rejectProtoKeys: false, maxJsonDepth: 0 },
    })
      .post("/items", ({ body }) => ({ received: Boolean(body) }))
      .build()
    const report = await fuzzRoute(app, "POST /items")
    expect(report.ok).toBe(false)
    const failedNames = report.failed.map((f) => f.case)
    expect(failedNames).toContain("smuggled method via X-HTTP-Method-Override")
    expect(failedNames).toContain("proto-pollution via __proto__")
    expect(failedNames).toContain("deeply nested JSON (>64 levels)")
  })
})
