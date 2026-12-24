import { afterEach, describe, expect, spyOn, test } from "bun:test"
import {
  Hyper,
  HyperError,
  MINIMAL_SECURITY,
  type StandardSchemaV1,
  app,
  created,
  invoke,
  ok,
  redirect,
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
})
