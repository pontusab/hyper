/**
 * Tests proving sync-first zero-Promise execution for `.derive()`, lifecycle hooks,
 * `preRoute` short-circuit plugins, sync Standard Schema validation, and post-boot
 * `.decorate()` / `defineEnv()` native `Bun.serve` fast paths.
 */

import { afterEach, describe, expect, test } from "bun:test"
import {
  DEFAULT_RESPONSE_HEADERS,
  Hyper,
  type HyperPlugin,
  STRICT_SECURITY,
  type StandardSchemaV1,
  app,
  createError,
  defineEnv,
  route,
  useEnv,
} from "../index.ts"

const syncSchema = <T>(parse: (v: unknown) => T | null): StandardSchemaV1<T> => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate(value) {
      const parsed = parse(value)
      return parsed !== null ? { value: parsed } : { issues: [{ message: "invalid" }] }
    },
  },
})

const asyncSchema = <T>(parse: (v: unknown) => T | null): StandardSchemaV1<T> => ({
  "~standard": {
    version: 1,
    vendor: "test",
    async validate(value) {
      await Bun.sleep(1)
      const parsed = parse(value)
      return parsed !== null ? { value: parsed } : { issues: [{ message: "invalid" }] }
    },
  },
})

describe("sync-first lifecycle dispatch", () => {
  test("sync .derive(), before/after/onError hooks, and preRoute return Response synchronously (zero Promises)", async () => {
    const order: string[] = []
    const lifecyclePlugin: HyperPlugin = {
      name: "sync-lifecycle",
      request: {
        preRoute: () => {
          order.push("preRoute")
          return undefined
        },
        before: ({ ctx }) => {
          order.push(`before:${(ctx as { reqTag?: string }).reqTag}`)
        },
        after: ({ res }) => {
          order.push("after")
          res.headers.set("x-after", "1")
        },
        onError: () => {
          order.push("onError")
        },
      },
    }

    const api = new Hyper()
      .derive(({ req }) => {
        order.push("derive")
        return { reqTag: req.headers.get("x-tag") ?? "none" }
      })
      .use(lifecyclePlugin)
      .get("/ping", ({ ctx }) => {
        order.push("handler")
        return { tag: ctx.reqTag }
      })
      .build()

    const out = api.fetch(new Request("http://local/ping", { headers: { "x-tag": "alpha" } }))
    // Strictly synchronous Response — no Promise allocation on the sync path.
    expect(out).toBeInstanceOf(Response)
    const res = out as Response
    expect(res.status).toBe(200)
    expect(res.headers.get("x-after")).toBe("1")
    expect(await res.json()).toEqual({ tag: "alpha" })
    expect(order).toEqual(["preRoute", "derive", "before:alpha", "handler", "after"])
  })

  test("sync params + query + headers Standard Schemas return Response synchronously", async () => {
    const paramsSchema = syncSchema((v) => {
      const id = (v as { id?: string })?.id
      return typeof id === "string" && /^\d+$/.test(id) ? { id: Number(id) } : null
    })
    const querySchema = syncSchema((v) => {
      const name = (v as { name?: string })?.name
      return typeof name === "string" ? { name } : null
    })
    const headersSchema = syncSchema((v) => {
      const ver = (v as { "x-ver"?: string })?.["x-ver"]
      return typeof ver === "string" ? { "x-ver": ver } : null
    })

    const api = new Hyper()
      .get(
        "/users/:id",
        { params: paramsSchema, query: querySchema, headers: headersSchema },
        ({ params, query, headers }) => ({
          id: params.id,
          name: query.name,
          ver: headers["x-ver"],
        }),
      )
      .build()

    const out = api.fetch(
      new Request("http://local/users/42?name=ada", { headers: { "x-ver": "2" } }),
    )
    expect(out).toBeInstanceOf(Response)
    expect(await (out as Response).json()).toEqual({ id: 42, name: "ada", ver: "2" })
  })

  test("sync throw inside after hook after async handler is caught by onError and formatted safely", async () => {
    const errors: unknown[] = []
    const api = new Hyper()
      .use({
        name: "after-throws",
        request: {
          after: () => {
            throw createError({ status: 418, code: "after_boom", message: "After failed" })
          },
          onError: ({ error }) => {
            errors.push(error)
          },
        },
      })
      .get("/async", async () => {
        await Bun.sleep(1)
        return { ok: true }
      })
      .build()

    const res = await api.fetch(new Request("http://local/async"))
    expect(res.status).toBe(418)
    expect(errors.length).toBe(1)
    expect(await res.json()).toMatchObject({ error: { code: "after_boom" } })
  })

  test("mixed async derive, before, async query schema, handler, and after preserve exact order", async () => {
    const order: string[] = []
    const qSchema = asyncSchema((v) => {
      const q = (v as { q?: string })?.q
      return typeof q === "string" ? { q } : null
    })

    const api = new Hyper()
      .derive(async () => {
        await Bun.sleep(1)
        order.push("derive1")
        return { a: 1 }
      })
      .derive(({ ctx }) => {
        order.push(`derive2:${ctx.a}`)
        return { b: ctx.a + 1 }
      })
      .use({
        name: "async-hooks",
        request: {
          before: async () => {
            await Bun.sleep(1)
            order.push("before")
          },
          after: async ({ res }) => {
            await Bun.sleep(1)
            order.push("after")
            res.headers.set("x-done", "yes")
          },
        },
      })
      .get("/search", { query: qSchema }, ({ ctx, query }) => {
        order.push("handler")
        return { a: ctx.a, b: ctx.b, q: query.q }
      })
      .build()

    const res = await api.fetch(new Request("http://local/search?q=hyper"))
    expect(res.status).toBe(200)
    expect(res.headers.get("x-done")).toBe("yes")
    expect(await res.json()).toEqual({ a: 1, b: 2, q: "hyper" })
    expect(order).toEqual(["derive1", "derive2:1", "before", "handler", "after"])
  })

  test("JSON POST with .derive() and lifecycle hooks validates body, enforces proto guard, and runs hooks", async () => {
    const order: string[] = []
    const bodySchema = syncSchema((v) => {
      const b = v as { name?: string }
      return typeof b?.name === "string" ? { name: b.name } : null
    })

    const api = new Hyper()
      .derive(() => {
        order.push("derive")
        return { traceId: "t_1" }
      })
      .use({
        name: "post-hooks",
        request: {
          before: () => {
            order.push("before")
          },
          after: ({ res }) => {
            order.push("after")
            res.headers.set("x-trace", "t_1")
          },
        },
      })
      .post("/users", { body: bodySchema }, ({ body, ctx }) => {
        order.push("handler")
        return { name: body.name, traceId: ctx.traceId }
      })
      .build()

    const okRes = await api.fetch(
      new Request("http://local/users", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "14" },
        body: '{"name":"Ada"}',
      }),
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("x-trace")).toBe("t_1")
    expect(await okRes.json()).toEqual({ name: "Ada", traceId: "t_1" })
    expect(order).toEqual(["derive", "before", "handler", "after"])

    const protoRes = await api.fetch(
      new Request("http://local/users", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "25" },
        body: '{"__proto__":{"a":1}}    ',
      }),
    )
    expect(protoRes.status).toBe(400)
    expect(await protoRes.json()).toMatchObject({
      error: { code: "prototype_pollution_rejected" },
    })
  })

  test("preserves Symbol-only plugin context keys across sync-first lifecycle dispatch", async () => {
    const SECRET_SYM = Symbol("secret-config")
    const seen: unknown[] = []
    const api = new Hyper()
      .use({
        name: "sym-context",
        context: () => ({ [SECRET_SYM]: "redacted-set" }),
        request: {
          before: ({ ctx }) => {
            seen.push((ctx as Record<PropertyKey, unknown>)[SECRET_SYM])
          },
        },
      })
      .get("/sym", ({ ctx }) => ({
        val: (ctx as Record<PropertyKey, unknown>)[SECRET_SYM],
      }))
      .build()

    const out = api.fetch(new Request("http://local/sym"))
    expect(out).toBeInstanceOf(Response)
    expect(await (out as Response).json()).toEqual({ val: "redacted-set" })
    expect(seen).toEqual(["redacted-set"])
  })
})

describe("post-boot native Bun.serve fast paths with .decorate() and defineEnv()", () => {
  const servers: Array<ReturnType<typeof Bun.serve>> = []
  afterEach(() => {
    while (servers.length > 0) servers.pop()?.stop(true)
  })

  test(".decorate() app serves GET and JSON POST through native Bun.serve routes", async () => {
    const api = new Hyper()
      .decorate(() => ({ prefix: "v1" }))
      .get("/info/:id", ({ params, ctx }) => ({ id: params.id, prefix: ctx.prefix }))
      .post("/echo", ({ body, ctx }) => ({ body, prefix: ctx.prefix }))
      .build()

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: api.routes,
      fetch: api.fetch,
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`

    const r1 = await fetch(`${base}/info/7`)
    expect(await r1.json()).toEqual({ id: "7", prefix: "v1" })
    // Second request runs on the warm post-boot fast path
    const r2 = await fetch(`${base}/info/8`)
    expect(await r2.json()).toEqual({ id: "8", prefix: "v1" })

    const p1 = await fetch(`${base}/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    })
    expect(await p1.json()).toEqual({ body: { hello: "world" }, prefix: "v1" })
  })

  test("defineEnv() preserves useEnv() scope on native Bun.serve GET and JSON POST routes", async () => {
    const envSchema = syncSchema((v) => {
      const e = v as { API_TAG?: string }
      return typeof e?.API_TAG === "string" ? { API_TAG: e.API_TAG } : null
    })
    const api = new Hyper()
      .use(defineEnv({ schema: envSchema, source: { API_TAG: "prod-1" } }))
      .get("/env", () => ({ tag: useEnv<{ API_TAG: string }>().API_TAG }))
      .post("/env", ({ body }) => ({ body, tag: useEnv<{ API_TAG: string }>().API_TAG }))
      .build()

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: api.routes,
      fetch: api.fetch,
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`

    const g1 = await fetch(`${base}/env`)
    expect(await g1.json()).toEqual({ tag: "prod-1" })
    const g2 = await fetch(`${base}/env`)
    expect(await g2.json()).toEqual({ tag: "prod-1" })

    const p1 = await fetch(`${base}/env`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ n: 1 }),
    })
    expect(await p1.json()).toEqual({ body: { n: 1 }, tag: "prod-1" })
  })

  test("async body schema failure and post-validation handler throw map cleanly to HTTP responses", async () => {
    const bodySchema = asyncSchema((v) => {
      const obj = v as { name?: string }
      return typeof obj?.name === "string" && obj.name.length > 0 ? { name: obj.name } : null
    })

    const api = new Hyper()
      .post("/validate", { body: bodySchema }, ({ body }) => {
        if (body.name === "boom") {
          throw createError({ status: 422, code: "handler_boom", message: "Handler rejected" })
        }
        return { ok: true, name: body.name }
      })
      .build()

    // 1. In-process app.fetch() (fastJsonPost)
    const fetchInvalid = await api.fetch(
      new Request("http://local/validate", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "11" },
        body: '{"name":""}',
      }),
    )
    expect(fetchInvalid.status).toBe(400)
    expect(await fetchInvalid.json()).toMatchObject({ error: { code: "validation_failed" } })

    const fetchBoom = await api.fetch(
      new Request("http://local/validate", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "15" },
        body: '{"name":"boom"}',
      }),
    )
    expect(fetchBoom.status).toBe(422)
    expect(await fetchBoom.json()).toMatchObject({ error: { code: "handler_boom" } })

    // 2. Real Bun.serve native route (compileJsonPost)
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: api.routes,
      fetch: api.fetch,
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`

    const serveInvalid = await fetch(`${base}/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "" }),
    })
    expect(serveInvalid.status).toBe(400)
    expect(await serveInvalid.json()).toMatchObject({ error: { code: "validation_failed" } })

    const serveBoom = await fetch(`${base}/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "boom" }),
    })
    expect(serveBoom.status).toBe(422)
    expect(await serveBoom.json()).toMatchObject({ error: { code: "handler_boom" } })
  })

  test("rawBody route enforces bodyLimitBytes even when Content-Length is spoofed small", async () => {
    const api = new Hyper()
      .post("/hook", { meta: { rawBody: true, bodyLimitBytes: 16 } }, async ({ req }) => ({
        len: (await req.text()).length,
      }))
      .build()

    const res = await api.fetch(
      new Request("http://local/hook", {
        method: "POST",
        headers: { "content-type": "text/plain", "content-length": "4" },
        body: "x".repeat(64),
      }),
    )
    expect(res.status).toBe(413)
    expect(await res.json()).toMatchObject({ error: { code: "body_too_large" } })
  })

  test("JSON POST honors route timeoutMs on both app.fetch() and Bun.serve", async () => {
    const api = new Hyper()
      .post("/slow", { meta: { timeoutMs: 30 } }, async ({ body }) => {
        await Bun.sleep(150)
        return { body }
      })
      .build()

    const fetchRes = await api.fetch(
      new Request("http://local/slow", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "7" },
        body: '{"a":1}',
      }),
    )
    expect(fetchRes.status).toBe(504)
    expect(await fetchRes.json()).toMatchObject({ error: { code: "request_timeout" } })

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: api.routes,
      fetch: api.fetch,
    })
    servers.push(server)
    const serveRes = await fetch(`http://127.0.0.1:${server.port}/slow`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ a: 1 }),
    })
    expect(serveRes.status).toBe(504)
    expect(await serveRes.json()).toMatchObject({ error: { code: "request_timeout" } })
  })
})

describe("security and fetch/serve parity regressions", () => {
  const servers: Array<ReturnType<typeof Bun.serve>> = []
  afterEach(() => {
    while (servers.length > 0) servers.pop()?.stop(true)
  })

  test("native static routes still enforce .derive() auth on Bun.serve", async () => {
    const api = new Hyper()
      .derive(({ req }) => {
        if (req.headers.get("authorization") !== "Bearer secret") {
          throw createError({ status: 401, code: "unauthorized", message: "Auth required" })
        }
        return { authed: true }
      })
      .use(route.get("/secret").staticJson({ classified: true }))
      .build()

    const fetchDenied = await api.fetch(new Request("http://local/secret"))
    expect(fetchDenied.status).toBe(401)

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: api.routes,
      fetch: api.fetch,
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`

    const serveDenied = await fetch(`${base}/secret`)
    expect(serveDenied.status).toBe(401)
    const serveOk = await fetch(`${base}/secret`, {
      headers: { authorization: "Bearer secret" },
    })
    expect(serveOk.status).toBe(200)
    expect(await serveOk.json()).toEqual({ classified: true })
  })

  test("native static routes enforce rejectMethodOverride under STRICT_SECURITY on Bun.serve", async () => {
    const api = new Hyper()
      .security(STRICT_SECURITY)
      .use(route.get("/health").staticJson({ ok: true }))
      .build()

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: api.routes,
      fetch: api.fetch,
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`

    const queryOverride = await fetch(`${base}/health?_method=DELETE`)
    expect(queryOverride.status).toBe(400)
    expect(await queryOverride.json()).toMatchObject({
      error: { code: "method_override_rejected" },
    })

    const headerOverride = await fetch(`${base}/health`, {
      headers: { "x-http-method-override": "DELETE" },
    })
    expect(headerOverride.status).toBe(400)
    expect(await headerOverride.json()).toMatchObject({
      error: { code: "method_override_rejected" },
    })
  })

  test("HTTP 404 emits all 6 default security headers under STRICT_SECURITY", async () => {
    const api = new Hyper()
      .security(STRICT_SECURITY)
      .get("/exists", () => ({ ok: true }))
      .build()

    const res = await api.fetch(new Request("http://local/missing"))
    expect(res.status).toBe(404)
    for (const [key, value] of Object.entries(DEFAULT_RESPONSE_HEADERS)) {
      expect(res.headers.get(key)).toBe(value)
    }
  })

  test("finalize() still adds remaining 5 security headers when handler sets x-content-type-options", async () => {
    const api = new Hyper()
      .security(STRICT_SECURITY)
      .get(
        "/partial",
        () =>
          new Response("ok", {
            headers: { "x-content-type-options": "nosniff", server: "leaked" },
          }),
      )
      .build()

    const res = await api.fetch(new Request("http://local/partial"))
    expect(res.status).toBe(200)
    expect(res.headers.get("server")).toBeNull()
    for (const [key, value] of Object.entries(DEFAULT_RESPONSE_HEADERS)) {
      expect(res.headers.get(key)).toBe(value)
    }
  })

  test("route meta.headers apply on Bun.serve minimal routes and strip server header overrides", async () => {
    const api = new Hyper()
      .get("/legacy", { meta: { headers: { Deprecation: "true", Server: "hidden" } } }, () => ({
        legacy: true,
      }))
      .build()

    const secureApi = new Hyper()
      .security(STRICT_SECURITY)
      .get("/legacy-sec", { meta: { headers: { Deprecation: "true", Server: "hidden" } } }, () => ({
        legacy: true,
      }))
      .build()

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: api.routes,
      fetch: api.fetch,
    })
    servers.push(server)
    const serveRes = await fetch(`http://127.0.0.1:${server.port}/legacy`)
    expect(serveRes.headers.get("deprecation")).toBe("true")
    expect(serveRes.headers.get("server")).toBeNull()

    const secRes = await secureApi.fetch(new Request("http://local/legacy-sec"))
    expect(secRes.headers.get("deprecation")).toBe("true")
    expect(secRes.headers.get("server")).toBeNull()
  })

  test("unframed app.fetch() aborts streaming ReadableStream exceeding bodyLimitBytes despite spoofed Content-Length", async () => {
    const api = new Hyper()
      .post("/upload", { meta: { bodyLimitBytes: 32 } }, ({ body }) => ({ body }))
      .build()

    let chunksPulled = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++
        if (chunksPulled > 20) {
          controller.close()
          return
        }
        controller.enqueue(new TextEncoder().encode('{"x":"01234567890123456789"}'))
      },
    })

    const res = await api.fetch(
      new Request("http://local/upload", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "4" },
        body,
      }),
    )
    expect(res.status).toBe(413)
    expect(chunksPulled).toBeLessThan(5)
    expect(await res.json()).toMatchObject({ error: { code: "body_too_large" } })
  })

  test("JSON array responses work identically across fetch and Bun.serve under DEFAULT and SECURE security", async () => {
    const defaultApi = new Hyper().get("/items", () => [{ id: 1 }, { id: 2 }]).build()
    const secureApi = new Hyper()
      .security(STRICT_SECURITY)
      .get("/items", () => [{ id: 1 }, { id: 2 }])
      .build()

    const s1 = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: defaultApi.routes,
      fetch: defaultApi.fetch,
    })
    const s2 = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: secureApi.routes,
      fetch: secureApi.fetch,
    })
    servers.push(s1, s2)

    const r1 = await fetch(`http://127.0.0.1:${s1.port}/items`)
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual([{ id: 1 }, { id: 2 }])

    const r2 = await fetch(`http://127.0.0.1:${s2.port}/items`)
    expect(r2.status).toBe(200)
    expect(await r2.json()).toEqual([{ id: 1 }, { id: 2 }])
    for (const [key, value] of Object.entries(DEFAULT_RESPONSE_HEADERS)) {
      expect(r2.headers.get(key)).toBe(value)
    }
  })

  test("sub-app mount preserves Symbol context keys from decorate() and derive()", async () => {
    const DEC_SYM = Symbol("sub-dec")
    const DER_SYM = Symbol("sub-der")
    const sub = new Hyper()
      .decorate(() => ({ [DEC_SYM]: "dec-val" }))
      .derive(() => ({ [DER_SYM]: "der-val" }))
      .get("/check", ({ ctx }) => ({
        dec: (ctx as Record<PropertyKey, unknown>)[DEC_SYM],
        der: (ctx as Record<PropertyKey, unknown>)[DER_SYM],
      }))

    const root = new Hyper().use("/sub", sub).build()
    const res = await root.fetch(new Request("http://local/sub/check"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ dec: "dec-val", der: "der-val" })
  })

  test("single .derive() returning a shared or frozen object stays isolated per request on Bun.serve and app.fetch()", async () => {
    const sharedFrozen = Object.freeze({ role: "guest" })
    const api = new Hyper()
      .derive(() => sharedFrozen)
      .get("/iso", ({ ctx }) => {
        const rec = ctx as Record<string, unknown>
        const prior = rec.mutated ?? null
        rec.mutated = "leaked"
        return { role: rec.role, prior }
      })
      .build()

    // app.fetch()
    const f1 = await api.fetch(new Request("http://local/iso"))
    const f2 = await api.fetch(new Request("http://local/iso"))
    expect(f1.status).toBe(200)
    expect(await f1.json()).toEqual({ role: "guest", prior: null })
    expect(f2.status).toBe(200)
    expect(await f2.json()).toEqual({ role: "guest", prior: null })

    // Bun.serve native route (compileDeriveHandler)
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: api.routes,
      fetch: api.fetch,
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`

    const s1 = await fetch(`${base}/iso`)
    const s2 = await fetch(`${base}/iso`)
    expect(s1.status).toBe(200)
    expect(await s1.json()).toEqual({ role: "guest", prior: null })
    expect(s2.status).toBe(200)
    expect(await s2.json()).toEqual({ role: "guest", prior: null })
  })

  test("rawBody route with async query schema does not double-lock req.body in lifecycle dispatch", async () => {
    const qSchema = asyncSchema((v) => {
      const tag = (v as { tag?: string })?.tag
      return typeof tag === "string" ? { tag } : null
    })

    const api = new Hyper()
      .derive(() => ({ trace: "ok" }))
      .post(
        "/raw-async",
        { query: qSchema, meta: { rawBody: true, bodyLimitBytes: 128 } },
        async ({ req, query, ctx }) => ({
          tag: query.tag,
          trace: ctx.trace,
          payload: await req.text(),
        }),
      )
      .build()

    const res = await api.fetch(
      new Request("http://local/raw-async?tag=v1", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "hello-raw-stream",
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ tag: "v1", trace: "ok", payload: "hello-raw-stream" })
  })

  test("malformed async body schema result returns 500 cleanly without unhandled rejection", async () => {
    const brokenAsyncBody = {
      "~standard": {
        version: 1,
        vendor: "broken",
        async validate() {
          await Bun.sleep(1)
          return undefined as unknown as { value: unknown }
        },
      },
    } as unknown as StandardSchemaV1<unknown>

    const directApi = new Hyper()
      .post("/broken", { body: brokenAsyncBody }, ({ body }) => ({ body }))
      .build()
    const lifecycleApi = new Hyper()
      .derive(() => ({ ok: true }))
      .post("/broken", { body: brokenAsyncBody }, ({ body }) => ({ body }))
      .build()

    const rFetch = await directApi.fetch(
      new Request("http://local/broken", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "7" },
        body: '{"a":1}',
      }),
    )
    expect(rFetch.status).toBe(500)

    const s1 = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: directApi.routes,
      fetch: directApi.fetch,
    })
    const s2 = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: lifecycleApi.routes,
      fetch: lifecycleApi.fetch,
    })
    servers.push(s1, s2)

    const rDirect = await fetch(`http://127.0.0.1:${s1.port}/broken`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ a: 1 }),
    })
    expect(rDirect.status).toBe(500)

    const rLife = await fetch(`http://127.0.0.1:${s2.port}/broken`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ a: 1 }),
    })
    expect(rLife.status).toBe(500)
  })

  test("async after hook honors route timeoutMs even when handler returns synchronously", async () => {
    const api = new Hyper()
      .use({
        name: "slow-after",
        request: {
          after: async () => {
            await Bun.sleep(150)
          },
        },
      })
      .get("/sync-handler", { meta: { timeoutMs: 30 } }, () => ({ ok: true }))
      .build()

    const res = await api.fetch(new Request("http://local/sync-handler"))
    expect(res.status).toBe(504)
    expect(await res.json()).toMatchObject({ error: { code: "request_timeout" } })
  })

  test("boot-aware instance.routes upgrades to warm native routes after ready() on decorated apps", async () => {
    const api = new Hyper({ security: { headers: false } })
      .decorate(() => ({ prefix: "hi" }))
      .use(route.get("/static").staticJson({ ok: true }))
      .get("/greet/:name", ({ ctx, params }) => ({ msg: `${ctx.prefix} ${params.name}` }))
      .post(
        "/echo",
        {
          body: syncSchema<{ v: number }>((v) =>
            v && typeof v === "object" && typeof (v as { v?: unknown }).v === "number"
              ? { v: (v as { v: number }).v }
              : null,
          ),
        },
        ({ ctx, body }) => ({ msg: `${ctx.prefix}:${body.v}` }),
      )
      .build()

    const beforeRoutes = api.routes
    await api.ready()
    const afterRoutes = api.routes
    // After ready(), `routes` recompiles once with the warm booted context (including native static Response).
    expect(afterRoutes).not.toBe(beforeRoutes)
    expect(typeof (beforeRoutes["/static"] as { GET: unknown }).GET).toBe("function")
    expect((afterRoutes["/static"] as { GET: unknown }).GET).toBeInstanceOf(Response)
    expect(api.routes).toBe(afterRoutes)

    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: api.routes,
      fetch: api.fetch,
    })
    servers.push(srv)

    const r1 = await fetch(`http://127.0.0.1:${srv.port}/static`)
    expect(await r1.json()).toEqual({ ok: true })
    const r2 = await fetch(`http://127.0.0.1:${srv.port}/greet/world`)
    expect(await r2.json()).toEqual({ msg: "hi world" })
    const r3 = await fetch(`http://127.0.0.1:${srv.port}/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ v: 42 }),
    })
    expect(await r3.json()).toEqual({ msg: "hi:42" })
  })

  test("compiled route middleware chains preserve order, ctx spread, route .derive(), and re-entrancy", async () => {
    const order: string[] = []
    const r1 = route
      .get("/single-derive")
      .derive(() => ({ role: "admin" }))
      .handle(({ ctx }) => ({ role: ctx.role }))

    const r2 = route
      .get("/async-derive")
      .derive(async () => ({ user: "alice" }))
      .derive(({ ctx }) => ({ label: `${ctx.user}:ok` }))
      .handle(({ ctx }) => ({ label: ctx.label }))

    const innerMw = ({ ctx, next }: { ctx: unknown; next: () => unknown }) => {
      ;(ctx as Record<string, unknown>).spreadSeen = true
      return next()
    }
    const r3 = route
      .get("/two-mw-reentrant")
      .use(async (args) => {
        order.push("mw1:before")
        ;(args.ctx as Record<string, unknown>).count = 0
        const first = await innerMw({
          ...args,
          next: () => args.next(),
        })
        const second = await args.next()
        order.push("mw1:after")
        return {
          first,
          second,
          count: (args.ctx as Record<string, unknown>).count,
          spreadSeen: (args.ctx as Record<string, unknown>).spreadSeen,
        }
      })
      .use(({ ctx, next }) => {
        order.push("mw2")
        ;(ctx as Record<string, unknown>).count =
          ((ctx as Record<string, unknown>).count as number) + 1
        return next()
      })
      .handle(({ ctx }) => ({ seen: (ctx as Record<string, unknown>).count }))

    const api = app({ security: { headers: false }, routes: [r1, r2, r3] })

    expect(await (await api.fetch(new Request("http://local/single-derive"))).json()).toEqual({
      role: "admin",
    })
    expect(await (await api.fetch(new Request("http://local/async-derive"))).json()).toEqual({
      label: "alice:ok",
    })
    expect(await (await api.fetch(new Request("http://local/two-mw-reentrant"))).json()).toEqual({
      first: { seen: 1 },
      second: { seen: 2 },
      count: 2,
      spreadSeen: true,
    })
    expect(order).toEqual(["mw1:before", "mw2", "mw2", "mw1:after"])
  })

  test("unframed app.fetch() JSON POST without Content-Length enforces limits, depth, proto-keys, and whitespace parity", async () => {
    const api = new Hyper({
      security: { headers: false, bodyLimitBytes: 64, maxJsonDepth: 4 },
    })
      .post("/items", { body: syncSchema((v) => v ?? { empty: true }) }, ({ body }) => ({ body }))
      .build()

    const rOk = await api.fetch(
      new Request("http://local/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: 1 }),
      }),
    )
    expect(rOk.status).toBe(200)
    expect(await rOk.json()).toEqual({ body: { ok: 1 } })

    const rWs = await api.fetch(
      new Request("http://local/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "   ",
      }),
    )
    // Strict RFC 8259 parity with Bun.serve `req.json()` and `parseJsonBody`: whitespace-only JSON is 400.
    expect(rWs.status).toBe(400)

    // Passing `server = null` before any Bun.serve request must NEVER enable socket-framed body bypass.
    const spoofed = new Request("http://local/items", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "5" },
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(JSON.stringify({ pad: "x".repeat(120) })))
          c.close()
        },
      }),
    })
    const rNullServer = await api.fetch(spoofed, null)
    expect(rNullServer.status).toBe(413)

    const rLarge = await api.fetch(
      new Request("http://local/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(100) }),
      }),
    )
    expect(rLarge.status).toBe(413)

    const rDeep = await api.fetch(
      new Request("http://local/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"a":{"b":{"c":{"d":{"e":1}}}}}',
      }),
    )
    expect(rDeep.status).toBe(400)

    const rProto = await api.fetch(
      new Request("http://local/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"__proto__":{"polluted":true}}',
      }),
    )
    expect(rProto.status).toBe(400)
  })

  test("zero-arg arrow fast path preserves rest/default/function arguments, async returns, errors, and STRICT_SECURITY", async () => {
    const fnWithArguments = function () {
      // eslint-disable-next-line prefer-rest-params -- deliberately testing `arguments[0]` safety
      return { path: new URL((arguments[0] as { req: Request }).req.url).pathname }
    } as unknown as () => { path: string }

    const api = new Hyper({ security: STRICT_SECURITY })
      .get("/json0", () => ({ ok: true }))
      .get("/async0", async () => ({ async: true }))
      .get("/boom0", () => {
        throw createError({ status: 418, code: "teapot", message: "short" })
      })
      .get("/rest", (...args) => ({ path: new URL(args[0].req.url).pathname }))
      .get("/default", (ctx = { req: new Request("http://fallback/nope") } as never) => ({
        path: new URL(ctx.req.url).pathname,
      }))
      .get("/arguments", fnWithArguments)
      .build()

    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: api.routes,
      fetch: api.fetch,
    })
    servers.push(srv)
    const base = `http://127.0.0.1:${srv.port}`

    const rJson = await fetch(`${base}/json0`)
    expect(rJson.status).toBe(200)
    expect(rJson.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await rJson.json()).toEqual({ ok: true })

    const rAsync = await fetch(`${base}/async0`)
    expect(rAsync.status).toBe(200)
    expect(rAsync.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await rAsync.json()).toEqual({ async: true })

    const rBoom = await fetch(`${base}/boom0`)
    expect(rBoom.status).toBe(418)
    expect(rBoom.headers.get("x-content-type-options")).toBe("nosniff")

    expect(await (await fetch(`${base}/rest`)).json()).toEqual({ path: "/rest" })
    expect(await (await fetch(`${base}/default`)).json()).toEqual({ path: "/default" })
    expect(await (await fetch(`${base}/arguments`)).json()).toEqual({ path: "/arguments" })
  })
})
