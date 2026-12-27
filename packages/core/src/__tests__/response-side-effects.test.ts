import { afterEach, describe, expect, spyOn, test } from "bun:test"
import {
  Hyper,
  HyperError,
  MINIMAL_SECURITY,
  type StandardSchemaV1,
  acceptsEncoding,
  app,
  created,
  group,
  invoke,
  ok,
  redirect,
  resource,
  route,
  validateResponses,
} from "../index.ts"

const stripUserSchema: StandardSchemaV1<unknown, { readonly id: string; readonly name: string }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate(value) {
      if (
        value &&
        typeof value === "object" &&
        typeof (value as Record<string, unknown>).id === "string" &&
        typeof (value as Record<string, unknown>).name === "string"
      ) {
        const rec = value as Record<string, string>
        return { value: { id: rec.id, name: rec.name } }
      }
      return { issues: [{ message: "Expected { id: string, name: string }", path: ["user"] }] }
    },
  },
}

const nameBodySchema: StandardSchemaV1<unknown, { readonly name: string }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate(value) {
      if (
        value &&
        typeof value === "object" &&
        typeof (value as Record<string, unknown>).name === "string"
      ) {
        return { value: { name: (value as Record<string, string>).name } }
      }
      return { issues: [{ message: "name required", path: ["name"] }] }
    },
  },
}

describe("ctx.cookies() & ctx.responseHeaders flushing", () => {
  test("flushes multiple cookies, deletions, and custom headers across response types", async () => {
    const api = app({
      security: { headers: true },
      routes: [
        route.get("/text").handle(({ cookies, responseHeaders }) => {
          cookies().set("sid", "abc123", { httpOnly: true, path: "/" })
          cookies().set("theme", "dark", { path: "/" })
          cookies().delete("legacy", { path: "/" })
          responseHeaders.set("x-custom", "yes")
          responseHeaders.set("server", "should-be-stripped")
          return "hello"
        }),
        route.get("/json").handle(({ cookies, responseHeaders }) => {
          cookies().set("a", "1")
          responseHeaders.append("set-cookie", "b=2; Path=/")
          responseHeaders.set("x-trace", "t-1")
          return { ok: true }
        }),
        route.get("/readonly-cookie").handle(({ cookies }) => ({
          seen: cookies().get("session") ?? null,
        })),
        route.get("/immutable-redirect").handle(({ cookies, responseHeaders }) => {
          cookies().set("flash", "saved", { path: "/" })
          responseHeaders.set("x-from", "redirect")
          return Response.redirect("https://example.com/next", 302)
        }),
        route.get("/helper-redirect").handle(({ cookies }) => {
          cookies().set("after", "login", { path: "/" })
          return redirect("/dashboard", 303)
        }),
        route.get("/async").handle(async ({ cookies, responseHeaders }) => {
          await Bun.sleep(1)
          cookies().set("async_c", "ok")
          responseHeaders.set("x-async", "done")
          return ok({ async: true })
        }),
        route.get("/error-drops-side-effects").handle(({ cookies, responseHeaders }) => {
          cookies().set("leaked", "nope")
          responseHeaders.set("x-leaked", "nope")
          throw new HyperError({ status: 403, code: "denied", message: "Denied" })
        }),
        route
          .post("/post-json")
          .body(nameBodySchema)
          .handle(({ body, cookies, responseHeaders }) => {
            cookies().set("created_by", body.name)
            responseHeaders.set("x-post", "1")
            return { name: body.name }
          }),
        route.get("/clean").handle(() => ({ clean: true })),
      ],
    })

    // Sync string + multiple cookies + deletion + server header stripping
    const rText = await api.fetch(new Request("http://local/text"))
    expect(rText.status).toBe(200)
    expect(await rText.text()).toBe("hello")
    expect(rText.headers.get("x-custom")).toBe("yes")
    expect(rText.headers.get("server")).toBeNull()
    expect(rText.headers.get("x-content-type-options")).toBe("nosniff")
    const textCookies = rText.headers.getSetCookie()
    expect(textCookies.length).toBe(3)
    expect(textCookies.some((c) => c.startsWith("sid=abc123") && c.includes("HttpOnly"))).toBe(true)
    expect(textCookies.some((c) => c.startsWith("theme=dark"))).toBe(true)
    expect(textCookies.some((c) => c.startsWith("legacy="))).toBe(true)

    // Plain object + both responseHeaders.append('set-cookie') and cookies().set()
    const rJson = await api.fetch(new Request("http://local/json"))
    expect(rJson.status).toBe(200)
    expect(await rJson.json()).toEqual({ ok: true })
    expect(rJson.headers.get("x-trace")).toBe("t-1")
    const jsonCookies = rJson.headers.getSetCookie()
    expect(jsonCookies.length).toBe(2)
    expect(jsonCookies.some((c) => c.startsWith("b=2"))).toBe(true)
    expect(jsonCookies.some((c) => c.startsWith("a=1"))).toBe(true)

    // Read-only cookie inspection emits NO Set-Cookie
    const rRead = await api.fetch(
      new Request("http://local/readonly-cookie", { headers: { cookie: "session=xyz" } }),
    )
    expect(await rRead.json()).toEqual({ seen: "xyz" })
    expect(rRead.headers.getSetCookie()).toEqual([])

    // Immutable Response.redirect() is cloned and still gets cookies + headers
    const rImm = await api.fetch(new Request("http://local/immutable-redirect"))
    expect(rImm.status).toBe(302)
    expect(rImm.headers.get("location")).toBe("https://example.com/next")
    expect(rImm.headers.get("x-from")).toBe("redirect")
    expect(rImm.headers.getSetCookie().some((c) => c.startsWith("flash=saved"))).toBe(true)

    // Hyper redirect() helper
    const rRedir = await api.fetch(new Request("http://local/helper-redirect"))
    expect(rRedir.status).toBe(303)
    expect(rRedir.headers.get("location")).toBe("/dashboard")
    expect(rRedir.headers.getSetCookie().some((c) => c.startsWith("after=login"))).toBe(true)

    // Async handler mutating after await
    const rAsync = await api.fetch(new Request("http://local/async"))
    expect(await rAsync.json()).toEqual({ async: true })
    expect(rAsync.headers.get("x-async")).toBe("done")
    expect(rAsync.headers.getSetCookie().some((c) => c.startsWith("async_c=ok"))).toBe(true)

    // Thrown error must not emit partial cookies/headers
    const rErr = await api.fetch(new Request("http://local/error-drops-side-effects"))
    expect(rErr.status).toBe(403)
    expect(rErr.headers.get("x-leaked")).toBeNull()
    expect(rErr.headers.getSetCookie()).toEqual([])

    // JSON POST fast-path flushes cookies & headers
    const payload = JSON.stringify({ name: "ada" })
    const rPost = await api.fetch(
      new Request("http://local/post-json", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.length),
        },
        body: payload,
      }),
    )
    expect(rPost.status).toBe(200)
    expect(await rPost.json()).toEqual({ name: "ada" })
    expect(rPost.headers.get("x-post")).toBe("1")
    expect(rPost.headers.getSetCookie().some((c) => c.startsWith("created_by=ada"))).toBe(true)

    // Sequential request isolation — prebaked header templates must never leak
    const rClean = await api.fetch(new Request("http://local/clean"))
    expect(await rClean.json()).toEqual({ clean: true })
    expect(rClean.headers.get("x-custom")).toBeNull()
    expect(rClean.headers.get("x-trace")).toBeNull()
    expect(rClean.headers.get("x-async")).toBeNull()
    expect(rClean.headers.getSetCookie()).toEqual([])
  })

  test("parity with Bun.serve under default security and MINIMAL_SECURITY", async () => {
    for (const security of [undefined, MINIMAL_SECURITY]) {
      const api = app({
        ...(security && { security }),
        routes: [
          route.get("/set").handle(({ cookies, responseHeaders }) => {
            cookies().set("k", "v", { path: "/" })
            responseHeaders.set("x-mode", security ? "minimal" : "default")
            return "ok"
          }),
          route.get("/plain").handle(() => "plain"),
          route
            .post("/post")
            .body(nameBodySchema)
            .handle(({ body, cookies }) => {
              cookies().set("who", body.name)
              return { who: body.name }
            }),
        ],
      })

      const server = Bun.serve({ port: 0, routes: api.routes, fetch: api.fetch })
      try {
        const base = `http://127.0.0.1:${server.port}`
        const r1 = await fetch(`${base}/set`)
        expect(await r1.text()).toBe("ok")
        expect(r1.headers.get("x-mode")).toBe(security ? "minimal" : "default")
        expect(r1.headers.getSetCookie().some((c) => c.startsWith("k=v"))).toBe(true)

        const r2 = await fetch(`${base}/plain`)
        expect(await r2.text()).toBe("plain")
        expect(r2.headers.get("x-mode")).toBeNull()
        expect(r2.headers.getSetCookie()).toEqual([])

        const r3 = await fetch(`${base}/post`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "linus" }),
        })
        expect(await r3.json()).toEqual({ who: "linus" })
        expect(r3.headers.getSetCookie().some((c) => c.startsWith("who=linus"))).toBe(true)
      } finally {
        await server.stop(true)
      }
    }
  })
})

describe("RouteBuilder.derive()", () => {
  test("chains sync and async per-route derivations in .use() order with request isolation", async () => {
    const order: string[] = []
    const r = route
      .get("/items/:id")
      .use(({ next }) => {
        order.push("use-1")
        return next()
      })
      .derive(({ req, params }) => {
        order.push("derive-1")
        return {
          actor: req.headers.get("x-actor") ?? "anon",
          itemId: (params as Record<string, string>).id,
        }
      })
      .use(({ ctx, next }) => {
        order.push(`use-2:${String(ctx.actor)}`)
        return next()
      })
      .derive(async ({ ctx }) => {
        await Bun.sleep(1)
        order.push("derive-2")
        return { greeting: `hi ${ctx.actor} on ${ctx.itemId}` }
      })
      .handle(({ ctx }) => ({
        actor: ctx.actor,
        greeting: ctx.greeting,
      }))

    expect(r.middlewareTags).toContain("@hyper/core:derive")

    const api = app({ routes: [r] })
    const res1 = await api.fetch(
      new Request("http://local/items/42", { headers: { "x-actor": "ada" } }),
    )
    expect(res1.status).toBe(200)
    expect(await res1.json()).toEqual({ actor: "ada", greeting: "hi ada on 42" })
    expect(order).toEqual(["use-1", "derive-1", "use-2:ada", "derive-2"])

    // Second request gets fresh derived context (no cross-request leak)
    const res2 = await api.fetch(new Request("http://local/items/99"))
    expect(await res2.json()).toEqual({ actor: "anon", greeting: "hi anon on 99" })

    // Works via invoke() too
    const inv = await invoke(api, {
      method: "GET",
      path: "/items/7",
      headers: { "x-actor": "grace" },
    })
    expect(inv.status).toBe(200)
    expect(inv.data).toEqual({ actor: "grace", greeting: "hi grace on 7" })
  })

  test("short-circuits with client-safe error when derive throws HyperError", async () => {
    let handlerRan = false
    const api = app({
      routes: [
        route
          .get("/protected")
          .derive(({ req }) => {
            if (!req.headers.get("authorization")) {
              throw new HyperError({ status: 401, code: "unauth", message: "Missing token" })
            }
            return { userId: "u1" }
          })
          .handle(({ ctx }) => {
            handlerRan = true
            return { userId: ctx.userId }
          }),
      ],
    })

    const res = await api.fetch(new Request("http://local/protected"))
    expect(res.status).toBe(401)
    expect(handlerRan).toBe(false)
    expect(await res.json()).toEqual({
      error: { status: 401, code: "unauth", message: "Missing token" },
    })
  })
})

describe("validateResponses() plugin", () => {
  let errSpy: ReturnType<typeof spyOn> | undefined

  afterEach(() => {
    errSpy?.mockRestore()
    errSpy = undefined
  })

  test("strips undeclared fields on plain return, ok(), and created() while keeping headers/cookies", async () => {
    const api = app({
      plugins: [validateResponses()],
      routes: [
        route
          .get("/plain")
          .responses({ 200: stripUserSchema })
          .handle(({ cookies }) => {
            cookies().set("v", "1")
            return { id: "1", name: "Ada", passwordHash: "super-secret" }
          }),
        route
          .get("/ok")
          .responses({ 200: stripUserSchema })
          .handle(() =>
            ok(
              { id: "2", name: "Grace", apiKey: "sk_live_secret" },
              { headers: { "x-tag": "ok" } },
            ),
          ),
        route
          .post("/create")
          .responses({ 201: stripUserSchema })
          .handle(() => created({ id: "3", name: "Linus", internalFlag: true })),
        route.get("/undeclared").handle(() => ({ anything: "goes", extra: 123 })),
      ],
    })

    const r1 = await api.fetch(new Request("http://local/plain"))
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ id: "1", name: "Ada" })
    expect(r1.headers.getSetCookie().some((c) => c.startsWith("v=1"))).toBe(true)

    const r2 = await api.fetch(new Request("http://local/ok"))
    expect(r2.status).toBe(200)
    expect(r2.headers.get("x-tag")).toBe("ok")
    expect(await r2.json()).toEqual({ id: "2", name: "Grace" })

    const r3 = await api.fetch(new Request("http://local/create", { method: "POST" }))
    expect(r3.status).toBe(201)
    expect(await r3.json()).toEqual({ id: "3", name: "Linus" })

    const r4 = await api.fetch(new Request("http://local/undeclared"))
    expect(await r4.json()).toEqual({ anything: "goes", extra: 123 })
  })

  test("fails closed with generic 500 in throw mode and never logs raw payload", async () => {
    errSpy = spyOn(console, "error").mockImplementation(() => {})
    const api = app({
      plugins: [validateResponses()],
      routes: [
        route
          .get("/bad")
          .responses({ 200: stripUserSchema })
          .handle(() => ({ id: 999, passwordHash: "TOP_SECRET_VALUE" })),
      ],
    })

    const res = await api.fetch(new Request("http://local/bad"))
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: { status: number; code: string; message: string } }
    expect(body.error.code).toBe("response_validation_failed")
    expect(body.error.message).toBe("Internal Server Error")
    expect(JSON.stringify(body)).not.toContain("TOP_SECRET_VALUE")
    expect(errSpy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain("TOP_SECRET_VALUE")
  })

  test("logs without failing in log mode and preserves .listen() parity", async () => {
    errSpy = spyOn(console, "error").mockImplementation(() => {})
    const api = new Hyper()
      .use(validateResponses({ mode: "log" }))
      .get("/bad", { responses: { 200: stripUserSchema } }, () => ({ bad: true }))

    const res = await api.fetch(new Request("http://local/bad"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ bad: true })
    expect(errSpy).toHaveBeenCalledTimes(1)

    const srv = await api.listen({ port: 0, hostname: "127.0.0.1", banner: false })
    try {
      const live = await fetch(`http://127.0.0.1:${srv.server!.port}/bad`)
      expect(live.status).toBe(200)
      expect(await live.json()).toEqual({ bad: true })
    } finally {
      await srv.close()
    }
  })

  test("handles null -> 204, HEAD, Blob/stream passthrough, and preserves multi-Set-Cookie", async () => {
    const api = app({
      plugins: [validateResponses()],
      routes: [
        route
          .get("/null-204")
          .responses({ 200: stripUserSchema })
          .handle(() => null),
        route
          .get("/multi-cookie")
          .responses({ 200: stripUserSchema })
          .handle(() => {
            const headers = new Headers({ "content-type": "application/json" })
            headers.append("set-cookie", "a=1; Path=/")
            headers.append("set-cookie", "b=2; Path=/")
            headers.set("server", "should-strip")
            return new Response(JSON.stringify({ id: "1", name: "Ada", secret: "nope" }), {
              status: 200,
              headers,
            })
          }),
        route
          .get("/blob")
          .responses({ 200: stripUserSchema })
          .handle(() => new Blob(["hello"], { type: "text/plain" })),
      ],
    })

    // null coerces to 204, so 200 schema does not reject it
    const rNull = await api.fetch(new Request("http://local/null-204"))
    expect(rNull.status).toBe(204)

    // HEAD on a validated JSON route succeeds without parsing an empty body
    const rHead = await api.fetch(new Request("http://local/multi-cookie", { method: "HEAD" }))
    expect(rHead.status).toBe(200)

    // Validated Response preserves multi-value Set-Cookie, strips Server, and strips undeclared keys
    const rMulti = await api.fetch(new Request("http://local/multi-cookie"))
    expect(rMulti.status).toBe(200)
    expect(await rMulti.json()).toEqual({ id: "1", name: "Ada" })
    expect(rMulti.headers.get("server")).toBeNull()
    expect(rMulti.headers.getSetCookie().length).toBe(2)

    // Blob / file returns bypass JSON schema validation
    const rBlob = await api.fetch(new Request("http://local/blob"))
    expect(rBlob.status).toBe(200)
    expect(await rBlob.text()).toBe("hello")
  })
})

describe("audit regressions: sub-app isolation, route.derive context, static headers, group.call, ws depth", () => {
  test("sub-app decorate() is strictly scoped to its sub-app and disposes on parent close", async () => {
    const disposed: string[] = []
    const subA = new Hyper()
      .decorate(() => ({
        service: "alpha",
        handle: {
          [Symbol.asyncDispose]: async () => {
            disposed.push("alpha")
          },
        },
      }))
      .derive(({ ctx }) => ({ seenInDerive: ctx.service }))
      .get("/info", ({ ctx }) => ({ service: ctx.service, seenInDerive: ctx.seenInDerive }))

    const subB = new Hyper()
      .decorate(() => ({
        service: "beta",
        handle: {
          [Symbol.dispose]: () => {
            disposed.push("beta")
          },
        },
      }))
      .derive(({ ctx }) => ({ seenInDerive: ctx.service }))
      .get("/info", ({ ctx }) => ({ service: ctx.service, seenInDerive: ctx.seenInDerive }))

    const root = new Hyper()
      .get("/root", ({ ctx }) => ({ service: ctx.service ?? null }))
      .use("/a", subA)
      .use("/b", subB)

    const rRoot = await root.fetch(new Request("http://local/root"))
    expect(await rRoot.json()).toEqual({ service: null })

    const rA = await root.fetch(new Request("http://local/a/info"))
    expect(await rA.json()).toEqual({ service: "alpha", seenInDerive: "alpha" })

    const rB = await root.fetch(new Request("http://local/b/info"))
    expect(await rB.json()).toEqual({ service: "beta", seenInDerive: "beta" })

    await root.close()
    expect(disposed.sort()).toEqual(["alpha", "beta"])
  })

  test("RouteBuilder.derive() receives query, headers, cookies, and responseHeaders lazily", async () => {
    const r = route
      .get("/profile")
      .derive(({ query, headers, cookies, responseHeaders }) => {
        const q = query as Record<string, string>
        const h = headers as Record<string, string>
        const token = cookies().get("tok") ?? h["x-token"] ?? "none"
        responseHeaders.set("x-derived-from", q.src ?? "default")
        cookies().set("seen", token)
        return { token }
      })
      .handle(({ ctx }) => ({ token: ctx.token }))

    const api = app({ routes: [r] })
    const res = await api.fetch(
      new Request("http://local/profile?src=web", { headers: { cookie: "tok=abc" } }),
    )
    expect(await res.json()).toEqual({ token: "abc" })
    expect(res.headers.get("x-derived-from")).toBe("web")
    expect(res.headers.getSetCookie().some((c) => c.startsWith("seen=abc"))).toBe(true)
  })

  test("staticResponse strips Server under MINIMAL_SECURITY and handles immutable overrides", async () => {
    const api = app({
      security: MINIMAL_SECURITY,
      routes: [
        route.get("/leaky").staticResponse(new Response("ok", { headers: { server: "nginx" } })),
        route
          .get("/redir")
          .deprecated({ reason: "moved" })
          .staticResponse(Response.redirect("https://example.com/", 301)),
      ],
    })

    const server = Bun.serve({ port: 0, routes: api.routes, fetch: api.fetch })
    try {
      const base = `http://127.0.0.1:${server.port}`
      const r1 = await fetch(`${base}/leaky`)
      expect(await r1.text()).toBe("ok")
      expect(r1.headers.get("server")).toBeNull()

      const r2 = await fetch(`${base}/redir`, { redirect: "manual" })
      expect(r2.status).toBe(301)
      expect(r2.headers.get("deprecation")).toBe("true")
    } finally {
      await server.stop(true)
    }
  })

  test("group.call() provides plain query/headers records and flushes response side effects", async () => {
    const g = group("/g").add(
      route.get("/echo").handle(({ query, headers, cookies, responseHeaders }) => {
        cookies().set("g", "1")
        responseHeaders.set("x-g", "ok")
        return ok({
          q: (query as Record<string, string>).page,
          h: (headers as Record<string, string>)["x-test"],
        })
      }),
    )

    const res = await g.call<Response>("GET", "/g/echo", {
      query: { page: "2" },
      headers: { "x-test": "yes" },
    })
    expect(await res.json()).toEqual({ q: "2", h: "yes" })
    expect(res.headers.get("x-g")).toBe("ok")
    expect(res.headers.getSetCookie().some((c) => c.startsWith("g=1"))).toBe(true)
  })

  test("rejects percent-encoded _method query overrides, normalizes resource() trailing slash, and guards invoke() params", async () => {
    const api = app({
      security: { rejectMethodOverride: true },
      routes: [
        route.post("/submit").handle(() => ({ ok: true })),
        route.get("/p/:toString").handle(({ params }) => ({ v: params.toString })),
        ...resource("/items/", {
          get: ({ params, cookies, responseHeaders }) => {
            cookies().set("r", params.id)
            responseHeaders.set("x-resource", "yes")
            return { id: params.id }
          },
        }),
      ],
    })

    // Percent-encoded _method (%5Fmethod) must still be rejected with 400
    const rEnc = await api.fetch(
      new Request("http://local/submit?%5Fmethod=DELETE", { method: "POST" }),
    )
    expect(rEnc.status).toBe(400)
    expect(((await rEnc.json()) as { error: { code: string } }).error.code).toBe(
      "method_override_rejected",
    )

    // Case-insensitive acceptsEncoding()
    expect(acceptsEncoding("br, gzip", "GZIP")).toBe(true)
    expect(acceptsEncoding("gzip;q=0", "GZIP")).toBe(false)

    // resource("/items/") normalizes trailing slash and exposes cookies + responseHeaders
    const rRes = await api.fetch(new Request("http://local/items/42"))
    expect(rRes.status).toBe(200)
    expect(await rRes.json()).toEqual({ id: "42" })
    expect(rRes.headers.get("x-resource")).toBe("yes")
    expect(rRes.headers.getSetCookie().some((c) => c.startsWith("r=42"))).toBe(true)

    // invoke() rejects inherited Object.prototype keys when a param is omitted
    await expect(
      invoke(api, { method: "GET", path: "/p/:toString", params: {} }),
    ).rejects.toMatchObject({ code: "missing_path_param" })
  })

  test("direct-header fast path preserves multi-value cookies, strips server, and honors custom content-type", async () => {
    const api = app({
      security: { headers: true },
      routes: [
        route.get("/text").handle(({ responseHeaders, cookies }) => {
          responseHeaders.set("x-powered-by", "custom")
          responseHeaders.set("server", "should-be-stripped")
          responseHeaders.set("content-type", "text/csv; charset=utf-8")
          cookies().set("a", "1")
          cookies().set("b", "2")
          return "a,b\n1,2"
        }),
        route.get("/json").handle(({ responseHeaders, cookies }) => {
          responseHeaders.set("x-custom", "yes")
          responseHeaders.set("server", "should-be-stripped")
          responseHeaders.set("content-type", "application/vnd.api+json")
          responseHeaders.set("x-content-type-options", "custom")
          cookies().set("s1", "v1")
          cookies().set("s2", "v2")
          return { ok: true }
        }),
      ],
    })

    const rText = await api.fetch(new Request("http://local/text"))
    expect(rText.status).toBe(200)
    expect(await rText.text()).toBe("a,b\n1,2")
    expect(rText.headers.get("x-powered-by")).toBe("custom")
    expect(rText.headers.get("server")).toBeNull()
    expect(rText.headers.get("content-type")).toBe("text/csv; charset=utf-8")
    expect(rText.headers.get("x-content-type-options")).toBe("nosniff")
    const textCookies = rText.headers.getSetCookie()
    expect(textCookies.some((c) => c.startsWith("a=1"))).toBe(true)
    expect(textCookies.some((c) => c.startsWith("b=2"))).toBe(true)

    const rJson = await api.fetch(new Request("http://local/json"))
    expect(rJson.status).toBe(200)
    expect(await rJson.json()).toEqual({ ok: true })
    expect(rJson.headers.get("x-custom")).toBe("yes")
    expect(rJson.headers.get("server")).toBeNull()
    expect(rJson.headers.get("content-type")).toBe("application/vnd.api+json")
    expect(rJson.headers.get("x-content-type-options")).toBe("custom")
    expect(rJson.headers.get("x-frame-options")).toBe("DENY")
    const jsonCookies = rJson.headers.getSetCookie()
    expect(jsonCookies.some((c) => c.startsWith("s1=v1"))).toBe(true)
    expect(jsonCookies.some((c) => c.startsWith("s2=v2"))).toBe(true)
  })
})
