import { describe, expect, test } from "bun:test"
import {
  type GroupBuilderLike,
  HyperError,
  SchemaValidationError,
  type StandardSchemaV1,
  app,
  fromPlainRouter,
  group,
  hyper,
  ok,
  problemJson,
  route,
} from "../index.ts"

function schema<T>(
  validate: (raw: unknown) => T | { issues: Array<{ message: string }> },
): StandardSchemaV1<T, T> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate(raw: unknown) {
        const res = validate(raw)
        if (res && typeof res === "object" && "issues" in res && Array.isArray(res.issues)) {
          return { issues: res.issues }
        }
        return { value: res as T }
      },
    },
  }
}

function asyncSchema<T>(
  validate: (raw: unknown) => Promise<T | { issues: Array<{ message: string }> }>,
): StandardSchemaV1<T, T> {
  return {
    "~standard": {
      version: 1,
      vendor: "test-async",
      async validate(raw: unknown) {
        const res = await validate(raw)
        if (res && typeof res === "object" && "issues" in res && Array.isArray(res.issues)) {
          return { issues: res.issues }
        }
        return { value: res as T }
      },
    },
  }
}

const apiKeyHeaders = schema<{ "x-api-key": string }>((raw) => {
  const rec = raw as Record<string, unknown>
  if (typeof rec?.["x-api-key"] !== "string" || rec["x-api-key"].length === 0) {
    return { issues: [{ message: "missing x-api-key" }] }
  }
  return { "x-api-key": rec["x-api-key"] }
})

const traceHeaders = schema<{ "x-trace-id": string }>((raw) => {
  const rec = raw as Record<string, unknown>
  if (typeof rec?.["x-trace-id"] !== "string" || rec["x-trace-id"].length === 0) {
    return { issues: [{ message: "missing x-trace-id" }] }
  }
  return { "x-trace-id": rec["x-trace-id"] }
})

const pageQuery = schema<{ page: number }>((raw) => {
  const rec = raw as Record<string, unknown>
  const n = Number(rec?.page)
  if (!Number.isInteger(n) || n < 1) return { issues: [{ message: "invalid page" }] }
  return { page: n }
})

const filterQuery = schema<{ tag: string }>((raw) => {
  const rec = raw as Record<string, unknown>
  if (typeof rec?.tag !== "string" || rec.tag.length === 0) {
    return { issues: [{ message: "missing tag" }] }
  }
  return { tag: rec.tag }
})

const orgParams = schema<{ orgId: number }>((raw) => {
  const rec = raw as Record<string, unknown>
  const n = Number(rec?.orgId)
  if (!Number.isInteger(n) || n < 1) return { issues: [{ message: "invalid orgId" }] }
  return { orgId: n }
})

const itemBody = schema<{ name: string }>((raw) => {
  const rec = raw as Record<string, unknown>
  if (typeof rec?.name !== "string" || rec.name.length === 0) {
    return { issues: [{ message: "missing name" }] }
  }
  return { name: rec.name }
})

describe("group composition", () => {
  test("prefix rewrites route paths", async () => {
    const g = group("/api").add(
      route.get("/users").handle(() => ok({ list: [] })),
      route.get("/users/:id").handle(({ params }) => ok({ id: (params as { id: string }).id })),
    )

    const a = app({ groups: [g] })
    const r1 = await a.fetch(new Request("http://localhost/api/users"))
    expect(r1.status).toBe(200)
    const r2 = await a.fetch(new Request("http://localhost/api/users/42"))
    expect(await r2.json()).toEqual({ id: "42" })
  })

  test("group.use prepends middleware to every route", async () => {
    const calls: string[] = []
    const g = group("/api")
      .use(async ({ next }) => {
        calls.push("group-mw")
        return next()
      })
      .add(route.get("/ping").handle(() => "pong"))

    const a = app({ groups: [g] })
    const res = await a.fetch(new Request("http://localhost/api/ping"))
    expect(res.status).toBe(200)
    expect(calls).toEqual(["group-mw"])
  })

  test("group.call invokes in-process", async () => {
    const g = group().add(route.post("/users").handle(({ body }) => ({ got: body })))
    const result = (await g.call("POST", "/users", { body: { x: 1 } })) as { got: unknown }
    expect(result.got).toEqual({ x: 1 })
  })

  test("merge combines two groups", async () => {
    const a1 = group("/v1").add(route.get("/a").handle(() => "a"))
    const a2 = group("/v1")
      .add(route.get("/b").handle(() => "b"))
      .merge(a1)
    const app1 = app({ groups: [a2] })
    const r = await app1.fetch(new Request("http://localhost/v1/a"))
    expect(r.status).toBe(200)
    expect(await r.text()).toBe("a")
  })

  test("plain-object router — nested keys become a group tree", async () => {
    const router = {
      users: {
        list: route.get("/users").handle(() => ok({ list: [] })),
        get: route
          .get("/users/:id")
          .handle(({ params }) => ok({ id: (params as { id: string }).id })),
      },
      health: route.get("/health").handle(() => "ok"),
    }
    const a = app({ router })
    expect((await a.fetch(new Request("http://localhost/users"))).status).toBe(200)
    expect((await a.fetch(new Request("http://localhost/health"))).status).toBe(200)
  })

  test("fromPlainRouter helper returns a GroupBuilder", () => {
    const g = fromPlainRouter({ health: route.get("/health").handle(() => "ok") })
    const built = g.build()
    expect(built.routes).toHaveLength(1)
  })
})

describe("GroupBuilder.derive(), .guard(), and verb methods", () => {
  test("chains typed sync and async .derive() scoped to subsequent routes and supports defer()", async () => {
    const deferred: string[] = []
    let deriveRuns = 0

    const g = group("/api")
      .get("/public", () => ({ ok: true }))
      .derive(({ req, defer }) => {
        deriveRuns++
        const user = req.headers.get("x-user") ?? "anon"
        defer(() => {
          deferred.push(`derive:${user}`)
        })
        return { user }
      })
      .derive(async ({ ctx }) => {
        await Promise.resolve()
        return { role: ctx.user === "alice" ? "admin" : "viewer" }
      })
      .get("/whoami", ({ ctx }) => ({ user: ctx.user, role: ctx.role }))

    const built = hyper().use(g).build()

    // Earlier route did NOT run derive
    const pub = await built.fetch(new Request("http://localhost/api/public"))
    expect(pub.status).toBe(200)
    expect(deriveRuns).toBe(0)

    // Subsequent route runs both derives in order with typed ctx
    const priv = await built.fetch(
      new Request("http://localhost/api/whoami", { headers: { "x-user": "alice" } }),
    )
    expect(priv.status).toBe(200)
    expect(await priv.json()).toEqual({ user: "alice", role: "admin" })
    expect(deriveRuns).toBe(1)

    await built.dispose()
    expect(deferred).toEqual(["derive:alice"])
  })

  test("fluent .guard() enforces schemas and middleware on subsequent routes without affecting earlier routes", async () => {
    const order: string[] = []
    const g = group("/api")
      .get("/open", () => ({ open: true }))
      .guard({
        headers: apiKeyHeaders,
        use: [
          ({ next, req }) => {
            order.push("guard-mw")
            if (req.headers.get("x-api-key") !== "secret") {
              throw new HyperError({ status: 403, code: "forbidden", message: "bad key" })
            }
            return next()
          },
        ],
      })
      .derive(({ headers }) => {
        order.push("derive")
        return { keyPrefix: headers["x-api-key"].slice(0, 3) }
      })
      .get("/secret", ({ ctx, headers }) => {
        order.push("handler")
        return { keyPrefix: ctx.keyPrefix, key: headers["x-api-key"] }
      })

    const built = hyper().use(g).build()

    // Earlier route is unaffected
    const openRes = await built.fetch(new Request("http://localhost/api/open"))
    expect(openRes.status).toBe(200)
    expect(order).toEqual([])

    // Missing guard header fails closed at schema stage (before guard-mw)
    const missingRes = await built.fetch(new Request("http://localhost/api/secret"))
    expect(missingRes.status).toBe(400)
    expect(order).toEqual([])

    // Wrong key fails in guard middleware (before derive/handler)
    const wrongRes = await built.fetch(
      new Request("http://localhost/api/secret", { headers: { "x-api-key": "wrong" } }),
    )
    expect(wrongRes.status).toBe(403)
    expect(order).toEqual(["guard-mw"])

    // Valid request executes guard-mw -> derive -> handler
    order.length = 0
    const okRes = await built.fetch(
      new Request("http://localhost/api/secret", { headers: { "x-api-key": "secret" } }),
    )
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ keyPrefix: "sec", key: "secret" })
    expect(order).toEqual(["guard-mw", "derive", "handler"])
  })

  test("callback-scoped .guard(opts, fn) isolates schemas, middleware, and derive from sibling routes", async () => {
    const trace: string[] = []

    const g = group("/v1")
      .derive(() => {
        trace.push("outer-derive")
        return { service: "billing" }
      })
      .get("/before", ({ ctx }) => ({ service: ctx.service }))
      .guard(
        {
          headers: apiKeyHeaders,
          use: [
            ({ next }) => {
              trace.push("scoped-mw")
              return next()
            },
          ],
        },
        (authed) =>
          authed
            .derive(({ headers }) => {
              trace.push("scoped-derive")
              return { tenant: `t:${headers["x-api-key"]}` }
            })
            .get("/inside", ({ ctx }) => ({ service: ctx.service, tenant: ctx.tenant })),
      )
      .get("/after", ({ ctx }) => ({ service: ctx.service }))

    const built = hyper().use(g).build()

    // Sibling before & after are NOT guarded
    expect((await built.fetch(new Request("http://localhost/v1/before"))).status).toBe(200)
    expect(trace).toEqual(["outer-derive"])

    trace.length = 0
    expect((await built.fetch(new Request("http://localhost/v1/after"))).status).toBe(200)
    expect(trace).toEqual(["outer-derive"])

    // Inside route enforces guard header
    trace.length = 0
    expect((await built.fetch(new Request("http://localhost/v1/inside"))).status).toBe(400)
    expect(trace).toEqual([])

    // Inside route runs outer-derive -> scoped-mw -> scoped-derive in exact order
    const okRes = await built.fetch(
      new Request("http://localhost/v1/inside", { headers: { "x-api-key": "acme" } }),
    )
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ service: "billing", tenant: "t:acme" })
    expect(trace).toEqual(["outer-derive", "scoped-mw", "scoped-derive"])
  })

  test("callback .guard() returning a separate GroupBuilder (e.g. g.prefix()) still fails closed", async () => {
    const g = group("/v1").guard({ headers: apiKeyHeaders }, (authed) =>
      authed.prefix("/admin").get("/stats", () => ({ secret: 42 })),
    )

    const built = hyper().use(g).build()
    expect((await built.fetch(new Request("http://localhost/v1/admin/stats"))).status).toBe(400)

    const okRes = await built.fetch(
      new Request("http://localhost/v1/admin/stats", { headers: { "x-api-key": "k" } }),
    )
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ secret: 42 })
  })

  test("guard schemas coexist with per-route schemas and nested guards (sync & async, fail-closed)", async () => {
    const asyncGuardHeader = asyncSchema<{ "x-region": string }>(async (raw) => {
      await Promise.resolve()
      const rec = raw as Record<string, unknown>
      if (typeof rec?.["x-region"] !== "string" || rec["x-region"].length === 0) {
        return { issues: [{ message: "missing x-region" }] }
      }
      return { "x-region": rec["x-region"] }
    })

    const g = group("/orgs/:orgId")
      .guard({ params: orgParams, headers: apiKeyHeaders, query: pageQuery })
      .guard({ headers: asyncGuardHeader })
      .get(
        "/items/:itemId",
        { headers: traceHeaders, query: filterQuery },
        ({ params, headers, query }) => ({
          orgId: params.orgId,
          itemId: params.itemId,
          apiKey: headers["x-api-key"],
          region: headers["x-region"],
          traceId: headers["x-trace-id"],
          page: query.page,
          tag: query.tag,
        }),
      )

    const built = hyper().use(g).build()

    // Missing guard header -> 400 (route schema does NOT overwrite guard schema)
    expect(
      (
        await built.fetch(
          new Request("http://localhost/orgs/7/items/abc?page=2&tag=news", {
            headers: { "x-region": "eu", "x-trace-id": "t1" },
          }),
        )
      ).status,
    ).toBe(400)

    // Missing nested async guard header -> 400
    expect(
      (
        await built.fetch(
          new Request("http://localhost/orgs/7/items/abc?page=2&tag=news", {
            headers: { "x-api-key": "k1", "x-trace-id": "t1" },
          }),
        )
      ).status,
    ).toBe(400)

    // Missing per-route header -> 400 (guard schema does NOT overwrite route schema)
    expect(
      (
        await built.fetch(
          new Request("http://localhost/orgs/7/items/abc?page=2&tag=news", {
            headers: { "x-api-key": "k1", "x-region": "eu" },
          }),
        )
      ).status,
    ).toBe(400)

    // Invalid guard query -> 400
    expect(
      (
        await built.fetch(
          new Request("http://localhost/orgs/7/items/abc?page=0&tag=news", {
            headers: { "x-api-key": "k1", "x-region": "eu", "x-trace-id": "t1" },
          }),
        )
      ).status,
    ).toBe(400)

    // Invalid guard param -> 400
    expect(
      (
        await built.fetch(
          new Request("http://localhost/orgs/nope/items/abc?page=2&tag=news", {
            headers: { "x-api-key": "k1", "x-region": "eu", "x-trace-id": "t1" },
          }),
        )
      ).status,
    ).toBe(400)

    // All schemas pass and every validated field is present
    const res = await built.fetch(
      new Request("http://localhost/orgs/7/items/abc?page=2&tag=news", {
        headers: { "x-api-key": "k1", "x-region": "eu", "x-trace-id": "t1" },
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      orgId: 7,
      itemId: "abc",
      apiKey: "k1",
      region: "eu",
      traceId: "t1",
      page: 2,
      tag: "news",
    })
  })

  test("all verb methods work and attach BODY_CAPS only to body-bearing verbs", async () => {
    const g = group("/res")
      .get("/a", () => ({ m: "GET" }))
      .head("/a", () => new Response(null, { status: 204, headers: { "x-head": "1" } }))
      .options("/a", () => new Response(null, { status: 204, headers: { "x-opt": "1" } }))
      .post("/a", { body: itemBody }, ({ body }) => ({ m: "POST", name: body.name }))
      .put("/a", { body: itemBody }, ({ body }) => ({ m: "PUT", name: body.name }))
      .patch("/a", { body: itemBody }, ({ body }) => ({ m: "PATCH", name: body.name }))
      .delete("/a", () => ({ m: "DELETE" }))

    const routes = g.toRouteGroup().routes
    for (const r of routes) {
      if (r.method === "GET" || r.method === "HEAD" || r.method === "OPTIONS") {
        expect(r.capabilities?.body).toBeUndefined()
      } else {
        expect(r.capabilities?.body).toBeDefined()
      }
    }

    const built = hyper().use(g).build()
    expect(await (await built.fetch(new Request("http://localhost/res/a"))).json()).toEqual({
      m: "GET",
    })
    expect(
      (await built.fetch(new Request("http://localhost/res/a", { method: "HEAD" }))).headers.get(
        "x-head",
      ),
    ).toBe("1")
    expect(
      (await built.fetch(new Request("http://localhost/res/a", { method: "OPTIONS" }))).headers.get(
        "x-opt",
      ),
    ).toBe("1")
    for (const method of ["POST", "PUT", "PATCH"] as const) {
      const res = await built.fetch(
        new Request("http://localhost/res/a", {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "box" }),
        }),
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ m: method, name: "box" })
    }
    expect(
      await (await built.fetch(new Request("http://localhost/res/a", { method: "DELETE" }))).json(),
    ).toEqual({ m: "DELETE" })
  })

  test("isolates per-request derived ctx across concurrent interleaved async requests", async () => {
    const g = group("/conc")
      .derive(async ({ req }) => {
        const id = req.headers.get("x-req-id") ?? ""
        await Bun.sleep(Number(id) % 5)
        return { reqId: id }
      })
      .get("/echo", async ({ ctx }) => {
        await Bun.sleep(2)
        return { reqId: ctx.reqId }
      })

    const built = hyper().use(g).build()
    const results = await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        const res = await built.fetch(
          new Request("http://localhost/conc/echo", { headers: { "x-req-id": String(i) } }),
        )
        return (await res.json()) as { reqId: string }
      }),
    )
    expect(results.map((r) => r.reqId)).toEqual(Array.from({ length: 20 }, (_, i) => String(i)))
  })

  test("group.call() enforces guard schemas (fail-closed)", async () => {
    const g = group("/api")
      .guard({ headers: apiKeyHeaders, query: pageQuery })
      .derive(({ headers }) => ({ key: headers["x-api-key"] }))
      .get("/items", ({ ctx, query }) => ({ key: ctx.key, page: query.page }))

    await expect(g.call("GET", "/api/items", { query: { page: "1" } })).rejects.toThrow(
      SchemaValidationError,
    )
    await expect(
      g.call("GET", "/api/items", { headers: { "X-Api-Key": "k" }, query: { page: "0" } }),
    ).rejects.toThrow(SchemaValidationError)

    const out = await g.call("GET", "/api/items", {
      headers: { "X-Api-Key": "secret" },
      query: { page: "3" },
    })
    expect(out).toEqual({ key: "secret", page: 3 })

    // Coerces FormData and URLSearchParams for schema-validated body routes in group.call()
    const uploadSchema = schema<{ avatar: File; title: string }>((raw) => {
      const rec = raw as Record<string, unknown>
      if (!(rec?.avatar instanceof File) || typeof rec?.title !== "string") {
        return { issues: [{ message: "invalid upload" }] }
      }
      return { avatar: rec.avatar, title: rec.title }
    })
    const tagsSchema = schema<{ tag: string[] }>((raw) => {
      const rec = raw as Record<string, unknown>
      if (!Array.isArray(rec?.tag)) return { issues: [{ message: "expected tag[]" }] }
      return { tag: rec.tag as string[] }
    })
    const forms = group("/f")
      .post("/upload", { body: uploadSchema }, async ({ body }) => ({
        title: body.title,
        text: await body.avatar.text(),
      }))
      .post("/tags", { body: tagsSchema }, ({ body }) => ({ tags: body.tag }))

    const fd = new FormData()
    fd.set("title", "pic")
    fd.set("avatar", new File(["bytes"], "p.txt"))
    expect(await forms.call("POST", "/f/upload", { body: fd })).toEqual({
      title: "pic",
      text: "bytes",
    })
    expect(
      await forms.call("POST", "/f/tags", { body: new URLSearchParams("tag=a&tag=b") }),
    ).toEqual({ tags: ["a", "b"] })
  })

  test("guarded static routes and derived routes maintain app.fetch() and Bun.serve .listen() parity", async () => {
    const makeApp = () =>
      hyper().use(
        group("/api")
          .guard({ headers: apiKeyHeaders })
          .get("/ping", "pong")
          .derive(({ headers }) => ({ key: headers["x-api-key"] }))
          .post("/echo", { body: itemBody }, ({ ctx, body }) => ({
            key: ctx.key,
            name: body.name,
          })),
      )

    const built = makeApp().build()
    const live = makeApp().listen({ port: 0, hostname: "127.0.0.1", banner: false })
    const base = `http://127.0.0.1:${live.server!.port}`

    try {
      // Guarded static route MUST fail closed with 400 when header is missing on BOTH fetch and listen
      const fBadStatic = await built.fetch(new Request("http://localhost/api/ping"))
      const lBadStatic = await fetch(`${base}/api/ping`)
      expect(fBadStatic.status).toBe(400)
      expect(lBadStatic.status).toBe(400)

      // Guarded static route succeeds when header is present
      const fOkStatic = await built.fetch(
        new Request("http://localhost/api/ping", { headers: { "x-api-key": "ok" } }),
      )
      const lOkStatic = await fetch(`${base}/api/ping`, { headers: { "x-api-key": "ok" } })
      expect(fOkStatic.status).toBe(200)
      expect(lOkStatic.status).toBe(200)
      expect(await lOkStatic.text()).toBe(await fOkStatic.text())

      // Guarded + derived POST route parity
      const fPost = await built.fetch(
        new Request("http://localhost/api/echo", {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": "k9" },
          body: JSON.stringify({ name: "widget" }),
        }),
      )
      const lPost = await fetch(`${base}/api/echo`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "k9" },
        body: JSON.stringify({ name: "widget" }),
      })
      expect(fPost.status).toBe(200)
      expect(lPost.status).toBe(200)
      expect(await lPost.json()).toEqual(await fPost.json())
    } finally {
      await live.close(true)
    }
  })

  test("isolates per-request derived ctx on POST routes with formatError over .listen() (decorated and undecorated)", async () => {
    for (const decorated of [false, true]) {
      const baseApp = hyper({ formatError: problemJson() })
      const withDec = decorated ? baseApp.decorate(() => ({ service: "orders" })) : baseApp
      const srv = withDec
        .use(
          group("/conc")
            .derive(async ({ req }) => {
              const id = req.headers.get("x-req-id") ?? ""
              await Bun.sleep(Number(id) % 5)
              return { reqId: id }
            })
            .post("/echo", { body: itemBody }, async ({ ctx, body }) => {
              await Bun.sleep(2)
              return { reqId: ctx.reqId, name: body.name }
            }),
        )
        .listen({ port: 0, hostname: "127.0.0.1", banner: false })

      const url = `http://127.0.0.1:${srv.server!.port}/conc/echo`
      try {
        const results = await Promise.all(
          Array.from({ length: 10 }, async (_, i) => {
            const res = await fetch(url, {
              method: "POST",
              headers: { "content-type": "application/json", "x-req-id": String(i) },
              body: JSON.stringify({ name: `item-${i}` }),
            })
            expect(res.status).toBe(200)
            return (await res.json()) as { reqId: string; name: string }
          }),
        )
        expect(results).toEqual(
          Array.from({ length: 10 }, (_, i) => ({ reqId: String(i), name: `item-${i}` })),
        )
      } finally {
        await srv.close(true)
      }
    }
  })

  test("blocks prototype pollution and forbidden keys in group.call() headers/query and merged guard values", async () => {
    const passthrough = schema<Record<string, unknown>>((raw) => raw as Record<string, unknown>)
    const g = group("/safe")
      .guard({ headers: passthrough, query: passthrough })
      .get("/echo", { headers: passthrough }, ({ headers, query }) => ({
        headerKeys: Object.keys(headers),
        queryKeys: Object.keys(query),
        headerProto: Object.getPrototypeOf(headers) === Object.prototype,
        isAdmin: (headers as Record<string, unknown>).isAdmin,
      }))

    const maliciousHeaders = JSON.parse(
      '{"__proto__":{"isAdmin":true},"constructor":"bad","prototype":"worse","x-ok":"1"}',
    ) as Record<string, string>
    const out = (await g.call("GET", "/safe/echo", {
      headers: maliciousHeaders,
      req: new Request("http://local/safe/echo?__proto__=x&constructor=y&prototype=z&ok=1"),
    })) as {
      headerKeys: string[]
      queryKeys: string[]
      headerProto: boolean
      isAdmin: unknown
    }
    expect(out).toEqual({
      headerKeys: ["x-ok"],
      queryKeys: ["ok"],
      headerProto: true,
      isAdmin: undefined,
    })
  })

  test("composing outer and inner guard.params preserves outer coercion without clobbering back to raw strings", async () => {
    const projectParams = schema<{ projectId: number }>((raw) => {
      const rec = raw as Record<string, unknown>
      const n = Number(rec?.projectId)
      if (!Number.isInteger(n) || n < 1) return { issues: [{ message: "invalid projectId" }] }
      return { projectId: n }
    })

    const sub = group("/orgs/:orgId/projects/:projectId")
      .guard({ params: projectParams })
      .get("/items/:itemId", ({ params }) => ({
        orgId: (params as Record<string, unknown>).orgId,
        projectId: params.projectId,
        itemId: params.itemId,
      }))

    const root = group().guard({ params: orgParams }).merge(sub)
    const built = hyper().use(root).build()

    const res = await built.fetch(new Request("http://localhost/orgs/7/projects/9/items/abc"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ orgId: 7, projectId: 9, itemId: "abc" })

    // Also verify guard.params + route.params aligns runtime & types
    const strict = group("/orgs/:orgId")
      .guard({ params: orgParams })
      .get("/projects/:projectId", { params: projectParams }, ({ params }) => ({
        orgId: params.orgId,
        projectId: params.projectId,
      }))
    const strictBuilt = hyper().use(strict).build()
    const strictRes = await strictBuilt.fetch(new Request("http://localhost/orgs/5/projects/8"))
    expect(strictRes.status).toBe(200)
    expect(await strictRes.json()).toEqual({ orgId: 5, projectId: 8 })
  })

  test("callback .guard() keeps both scoped and external-return routes, merge() forwards lazy entries, and GroupBuilderLike works everywhere", async () => {
    // 1. Callback .guard() registering on scoped AND returning g.prefix()
    const both = group("/v1").guard({ headers: apiKeyHeaders }, (g) => {
      g.get("/a", () => ({ route: "a" }))
      return g.prefix("/sub").get("/b", () => ({ route: "b" }))
    })
    const bothBuilt = hyper().use(both).build()
    expect((await bothBuilt.fetch(new Request("http://localhost/v1/a"))).status).toBe(400)
    expect((await bothBuilt.fetch(new Request("http://localhost/v1/sub/b"))).status).toBe(400)
    expect(
      await (
        await bothBuilt.fetch(
          new Request("http://localhost/v1/a", { headers: { "x-api-key": "k" } }),
        )
      ).json(),
    ).toEqual({ route: "a" })
    expect(
      await (
        await bothBuilt.fetch(
          new Request("http://localhost/v1/sub/b", { headers: { "x-api-key": "k" } }),
        )
      ).json(),
    ).toEqual({ route: "b" })

    // 2. merge() preserves unresolved lazy entries under parent's guard
    const lazySub = group("/lazy").lazy(async () => group("/lazy").get("/x", () => ({ ok: true })))
    const rootLazy = group().guard({ headers: apiKeyHeaders }).merge(lazySub)
    await rootLazy.resolve()
    const lazyBuilt = hyper().use(rootLazy).build()
    expect((await lazyBuilt.fetch(new Request("http://localhost/lazy/x"))).status).toBe(400)
    expect(
      await (
        await lazyBuilt.fetch(
          new Request("http://localhost/lazy/x", { headers: { "x-api-key": "k" } }),
        )
      ).json(),
    ).toEqual({ ok: true })

    // 3. Structural GroupBuilderLike works in Hyper.use() and GroupBuilder.guard()
    const customLike: GroupBuilderLike = {
      toRouteGroup: () => ({
        prefix: "/custom",
        routes: [route.get("/custom/ping").handle(() => ({ from: "like" }))],
      }),
    }
    const likeBuilt = hyper().use(customLike).build()
    expect(
      await (await likeBuilt.fetch(new Request("http://localhost/custom/ping"))).json(),
    ).toEqual({ from: "like" })

    const guardedLike = group().guard({ headers: apiKeyHeaders }, () => customLike)
    const guardedLikeBuilt = hyper().use(guardedLike).build()
    expect((await guardedLikeBuilt.fetch(new Request("http://localhost/custom/ping"))).status).toBe(
      400,
    )
    expect(
      await (
        await guardedLikeBuilt.fetch(
          new Request("http://localhost/custom/ping", { headers: { "x-api-key": "k" } }),
        )
      ).json(),
    ).toEqual({ from: "like" })
  })
})
