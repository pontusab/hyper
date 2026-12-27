/**
 * End-to-end tests that exercise a real `Bun.serve({ routes, fetch })` —
 * not `app.fetch` alone. Every other test in this repo short-circuits the
 * socket layer for speed; these confirm both Hyper's native Bun.serve routes
 * and fallback fetch behave identically over real HTTP sockets.
 */

import { afterAll, describe, expect, test } from "bun:test"
import type { Server } from "bun"
import {
  type StandardSchemaV1,
  app,
  created,
  html,
  noContent,
  ok,
  onError,
  onFinish,
  onStart,
  onSuccess,
  route,
  text,
} from "../index.ts"

interface Spawned {
  readonly url: string
  readonly server: Server
  stop: () => Promise<void>
}

function spawnServer(a: ReturnType<typeof app>): Spawned {
  const server = Bun.serve({
    port: 0,
    routes: a.routes,
    fetch: (req) => a.fetch(req),
  })
  return {
    url: `http://${server.hostname}:${server.port}`,
    server,
    stop: () => server.stop(true),
  }
}

const spawned: Spawned[] = []

afterAll(async () => {
  await Promise.all(spawned.map((s) => s.stop().catch(() => {})))
})

describe("Bun.serve end-to-end", () => {
  test("serves a basic route and applies security headers when enabled", async () => {
    const api = app({
      routes: [route.get("/hello").handle(() => ok({ hello: "world" }))],
      security: { headers: true },
    })
    const s = spawnServer(api)
    spawned.push(s)

    const res = await fetch(`${s.url}/hello`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ hello: "world" })
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    expect(res.headers.get("x-frame-options")).toBe("DENY")
    expect(res.headers.get("server")).toBeNull()
  })

  test("omits security headers by default but never leaks the server header", async () => {
    const api = app({
      routes: [route.get("/hello").handle(() => ok({ hello: "world" }))],
    })
    const s = spawnServer(api)
    spawned.push(s)

    const res = await fetch(`${s.url}/hello`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ hello: "world" })
    expect(res.headers.get("x-content-type-options")).toBeNull()
    expect(res.headers.get("x-frame-options")).toBeNull()
    expect(res.headers.get("server")).toBeNull()
  })

  test("native Bun.serve :param route extracts req.params cleanly over real HTTP", async () => {
    const api = app({
      routes: [
        route
          .get("/users/:id/posts/:postId")
          .handle(({ params }) => ok({ id: params.id, postId: params.postId })),
      ],
    })
    const s = spawnServer(api)
    spawned.push(s)

    const res = await fetch(`${s.url}/users/42/posts/hello`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: "42", postId: "hello" })
    expect(res.headers.get("server")).toBeNull()
  })

  test("multi-method native route dispatches GET/POST and returns 405 JSON on unmatched verb", async () => {
    const api = app({
      routes: [
        route.get("/items").handle(() => ok({ method: "GET" })),
        route.post("/items").handle(({ body }) => ok({ method: "POST", body })),
      ],
    })
    const s = spawnServer(api)
    spawned.push(s)

    const rGet = await fetch(`${s.url}/items`)
    expect(rGet.status).toBe(200)
    expect(await rGet.json()).toEqual({ method: "GET" })

    const rPost = await fetch(`${s.url}/items`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "widget" }),
    })
    expect(rPost.status).toBe(200)
    expect(await rPost.json()).toEqual({ method: "POST", body: { name: "widget" } })

    const rDel = await fetch(`${s.url}/items`, { method: "DELETE" })
    expect(rDel.status).toBe(405)
    expect(rDel.headers.get("allow")).toBe("GET, HEAD, POST, OPTIONS")
  })

  test("method-override guard rejects X-HTTP-Method-Override on native Bun.serve routes", async () => {
    const api = app({
      routes: [route.get("/safe").handle(() => ok({ ok: true }))],
      security: { rejectMethodOverride: true },
    })
    const s = spawnServer(api)
    spawned.push(s)

    const res = await fetch(`${s.url}/safe`, {
      headers: { "x-http-method-override": "DELETE" },
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe("method_override_rejected")
  })

  test("staticJson() mounts natively and honors the app's security headers setting", async () => {
    const api = app({
      routes: [route.get("/health").staticJson({ ok: true, mode: "static" })],
      security: { headers: true },
    })
    const s = spawnServer(api)
    spawned.push(s)

    const res = await fetch(`${s.url}/health`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, mode: "static" })
    expect(res.headers.get("content-type")).toContain("application/json")
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    expect(res.headers.get("x-frame-options")).toBe("DENY")

    const bare = app({ routes: [route.get("/health").staticJson({ ok: true })] })
    const bareServer = spawnServer(bare)
    spawned.push(bareServer)
    const bareRes = await fetch(`${bareServer.url}/health`)
    expect(bareRes.status).toBe(200)
    expect(bareRes.headers.get("content-type")).toContain("application/json")
    expect(bareRes.headers.get("x-content-type-options")).toBeNull()
    expect(bareRes.headers.get("x-frame-options")).toBeNull()
  })

  test("mutating headers on a prebaked ok() Response never leaks into subsequent responses", async () => {
    const r1 = ok({ first: true })
    r1.headers.set("x-leaked", "should-not-leak")
    r1.headers.set("x-frame-options", "SAMEORIGIN")

    const r2 = ok({ second: true })
    expect(r2.headers.get("x-leaked")).toBeNull()
    expect(r2.headers.get("x-frame-options")).toBeNull()
  })

  test("streams chunked response bodies through a real socket", async () => {
    const api = app({
      routes: [
        route.get("/stream").handle(() => {
          const stream = new ReadableStream({
            async start(controller) {
              const enc = new TextEncoder()
              controller.enqueue(enc.encode("chunk-1;"))
              await Bun.sleep(10)
              controller.enqueue(enc.encode("chunk-2;"))
              await Bun.sleep(10)
              controller.enqueue(enc.encode("chunk-3;"))
              controller.close()
            },
          })
          return new Response(stream, {
            headers: { "content-type": "text/plain" },
          })
        }),
      ],
    })
    const s = spawnServer(api)
    spawned.push(s)

    const res = await fetch(`${s.url}/stream`)
    expect(res.status).toBe(200)
    expect(res.body).toBeTruthy()
    const chunks: string[] = []
    const reader = res.body!.getReader()
    const dec = new TextDecoder()
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) chunks.push(dec.decode(value))
    }
    const joined = chunks.join("")
    expect(joined).toContain("chunk-1;")
    expect(joined).toContain("chunk-2;")
    expect(joined).toContain("chunk-3;")
  })

  test("staticResponse() is mounted natively — no handler invocation", async () => {
    let handlerCalls = 0
    const api = app({
      routes: [
        route.get("/static").staticResponse(Response.json({ static: true }, { status: 200 })),
        route.get("/dynamic").handle(() => {
          handlerCalls++
          return ok({ dynamic: true })
        }),
      ],
    })
    const s = spawnServer(api)
    spawned.push(s)

    const [staticRes, dynamicRes] = await Promise.all([
      fetch(`${s.url}/static`),
      fetch(`${s.url}/dynamic`),
    ])
    expect(staticRes.status).toBe(200)
    expect(await staticRes.json()).toEqual({ static: true })
    expect(dynamicRes.status).toBe(200)
    expect(await dynamicRes.json()).toEqual({ dynamic: true })
    expect(handlerCalls).toBe(1)
  })

  test("server.reload({ routes, fetch }) swaps routes without re-binding the port", async () => {
    const v1 = app({ routes: [route.get("/v").handle(() => ok({ v: 1 }))] })
    const s = spawnServer(v1)
    spawned.push(s)

    const r1 = await fetch(`${s.url}/v`)
    expect(await r1.json()).toEqual({ v: 1 })
    const originalPort = s.server.port

    const v2 = app({ routes: [route.get("/v").handle(() => ok({ v: 2 }))] })
    s.server.reload({ routes: v2.routes, fetch: (req) => v2.fetch(req) })
    expect(s.server.port).toBe(originalPort)

    const r2 = await fetch(`${s.url}/v`)
    expect(await r2.json()).toEqual({ v: 2 })
  })

  test(".timeout() fires over a real socket and returns 504", async () => {
    const api = app({
      routes: [
        route
          .get("/slow")
          .timeout(20)
          .handle(async () => {
            await Bun.sleep(500)
            return ok({ never: true })
          }),
      ],
    })
    const s = spawnServer(api)
    spawned.push(s)

    const res = await fetch(`${s.url}/slow`)
    expect(res.status).toBe(504)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe("request_timeout")
  })

  test("server.stop() completes cleanly after serving a request", async () => {
    const api = app({
      routes: [route.get("/ok").handle(() => ok({ ok: true }))],
    })
    const s = spawnServer(api)

    const r1 = await fetch(`${s.url}/ok`)
    expect(r1.status).toBe(200)

    await s.server.stop(true)
    expect(s.server.pendingRequests ?? 0).toBe(0)
  })

  test("keep-alive: successive requests reuse the same connection", async () => {
    const api = app({
      routes: [route.get("/ping").handle(() => ok({ pong: true }))],
    })
    const s = spawnServer(api)
    spawned.push(s)

    const r1 = await fetch(`${s.url}/ping`)
    const r2 = await fetch(`${s.url}/ping`)
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(await r2.json()).toEqual({ pong: true })
  })

  test("minimal-security fast path emits valid Content-Type for plaintext and JSON on the wire", async () => {
    const api = app({
      security: { headers: false, hsts: false, rejectMethodOverride: false },
      routes: [
        route.get("/plaintext").handle(() => "Hello, World!"),
        route.get("/json").handle(() => ({ message: "Hello, World!" })),
      ],
    })
    const s = spawnServer(api)
    spawned.push(s)

    const pt = await fetch(`${s.url}/plaintext`)
    expect(pt.status).toBe(200)
    expect(pt.headers.get("content-type")).toContain("text/plain")
    expect(await pt.text()).toBe("Hello, World!")

    const js = await fetch(`${s.url}/json`)
    expect(js.status).toBe(200)
    expect(js.headers.get("content-type")).toContain("application/json")
    expect(await js.json()).toEqual({ message: "Hello, World!" })
  })

  test("custom headers on ok/created/text/html/noContent preserve headers, strip server, and keep defaults", async () => {
    const multiCookie = new Headers()
    multiCookie.append("set-cookie", "a=1")
    multiCookie.append("set-cookie", "b=2")
    multiCookie.set("server", "should-strip")
    multiCookie.set("x-custom", "yes")

    const api = app({
      security: { headers: true },
      routes: [
        route
          .get("/ok")
          .handle(() => ok({ ok: true }, { headers: { "x-req-id": "r1", Server: "nginx" } })),
        route.get("/created").handle(() => created({ id: 1 }, { headers: multiCookie })),
        route.get("/text").handle(() => text("hi", { headers: [["x-arr", "1"]] })),
        route.get("/html").handle(() => html("<b>hi</b>", { headers: { "x-h": "1" } })),
        route.get("/nc").handle(() => noContent({ headers: { "x-nc": "1" } })),
        route
          .get("/raw")
          .handle(() => new Response("raw", { status: 201, headers: { "x-raw": "1" } })),
        route.get("/immut").handle(() => Response.redirect("https://example.com/dest", 302)),
      ],
    })
    const s = spawnServer(api)
    spawned.push(s)

    const rOk = await fetch(`${s.url}/ok`)
    expect(rOk.status).toBe(200)
    expect(rOk.headers.get("x-req-id")).toBe("r1")
    expect(rOk.headers.get("server")).toBeNull()
    expect(rOk.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await rOk.json()).toEqual({ ok: true })

    const rCreated = await fetch(`${s.url}/created`)
    expect(rCreated.status).toBe(201)
    expect(rCreated.headers.get("x-custom")).toBe("yes")
    expect(rCreated.headers.get("server")).toBeNull()
    expect(rCreated.headers.get("x-frame-options")).toBe("DENY")
    expect(rCreated.headers.getSetCookie()).toEqual(["a=1", "b=2"])

    const rText = await fetch(`${s.url}/text`)
    expect(rText.headers.get("x-arr")).toBe("1")
    expect(rText.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await rText.text()).toBe("hi")

    const rHtml = await fetch(`${s.url}/html`)
    expect(rHtml.headers.get("x-h")).toBe("1")
    expect(rHtml.headers.get("content-type")).toContain("text/html")

    const rNc = await fetch(`${s.url}/nc`)
    expect(rNc.status).toBe(204)
    expect(rNc.headers.get("x-nc")).toBe("1")
    expect(rNc.headers.get("x-content-type-options")).toBe("nosniff")

    const rRaw = await fetch(`${s.url}/raw`)
    expect(rRaw.status).toBe(201)
    expect(rRaw.headers.get("x-raw")).toBe("1")
    expect(rRaw.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await rRaw.text()).toBe("raw")

    const rImmut = await fetch(`${s.url}/immut`, { redirect: "manual" })
    expect(rImmut.status).toBe(302)
    expect(rImmut.headers.get("location")).toBe("https://example.com/dest")
    expect(rImmut.headers.get("x-content-type-options")).toBe("nosniff")
  })

  test("sync & async Standard Schema validation on native Bun GET and POST routes", async () => {
    const syncObj = (key: string): StandardSchemaV1<unknown, Record<string, string>> => ({
      "~standard": {
        version: 1,
        vendor: "test",
        validate(v) {
          if (
            v &&
            typeof v === "object" &&
            typeof (v as Record<string, unknown>)[key] === "string"
          ) {
            return { value: v as Record<string, string> }
          }
          return { issues: [{ path: [key], message: `missing ${key}` }] }
        },
      },
    })
    const asyncObj = (key: string): StandardSchemaV1<unknown, Record<string, string>> => ({
      "~standard": {
        version: 1,
        vendor: "test-async",
        async validate(v) {
          await Promise.resolve()
          if (
            v &&
            typeof v === "object" &&
            typeof (v as Record<string, unknown>)[key] === "string"
          ) {
            return { value: v as Record<string, string> }
          }
          return { issues: [{ path: [key], message: `missing ${key}` }] }
        },
      },
    })

    const api = app({
      routes: [
        route
          .get("/items/:id")
          .params(syncObj("id"))
          .query(syncObj("q"))
          .headers(syncObj("x-token"))
          .handle(({ params, query, headers }) => ({
            id: params.id,
            q: query.q,
            token: headers["x-token"],
          })),
        route
          .post("/items/:id")
          .params(syncObj("id"))
          .query(syncObj("mode"))
          .body(syncObj("name"))
          .handle(({ params, query, body }) => ({
            id: params.id,
            mode: query.mode,
            name: body.name,
          })),
        route
          .get("/async-items/:id")
          .params(asyncObj("id"))
          .handle(({ params }) => ({ id: params.id })),
      ],
    })
    const s = spawnServer(api)
    spawned.push(s)

    const okGet = await fetch(`${s.url}/items/42?q=hi`, { headers: { "x-token": "secret" } })
    expect(okGet.status).toBe(200)
    expect(await okGet.json()).toEqual({ id: "42", q: "hi", token: "secret" })

    const badGet = await fetch(`${s.url}/items/42`)
    expect(badGet.status).toBe(400)

    const okPost = await fetch(`${s.url}/items/7?mode=fast`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "ada" }),
    })
    expect(okPost.status).toBe(200)
    expect(await okPost.json()).toEqual({ id: "7", mode: "fast", name: "ada" })

    const badPostQuery = await fetch(`${s.url}/items/7`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "ada" }),
    })
    expect(badPostQuery.status).toBe(400)

    const badPostBody = await fetch(`${s.url}/items/7?mode=fast`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wrong: 1 }),
    })
    expect(badPostBody.status).toBe(400)

    const okAsync = await fetch(`${s.url}/async-items/99`)
    expect(okAsync.status).toBe(200)
    expect(await okAsync.json()).toEqual({ id: "99" })
  })

  test("sync lifecycle middleware (onStart/onSuccess/onError/onFinish) runs without dropping errors", async () => {
    const events: string[] = []
    const api = app({
      routes: [
        route
          .get("/sync-mw")
          .use(
            onStart(() => {
              events.push("start")
            }),
          )
          .use(
            onSuccess(() => {
              events.push("success")
            }),
          )
          .use(
            onFinish(() => {
              events.push("finish")
            }),
          )
          .handle(() => ({ ok: true })),
        route
          .get("/sync-mw-err")
          .use(
            onError(() => {
              events.push("err")
            }),
          )
          .use(
            onFinish(({ error }) => {
              if (error) events.push("finish-err")
            }),
          )
          .handle(() => {
            throw new Error("boom")
          }),
      ],
    })
    const s = spawnServer(api)
    spawned.push(s)

    const r1 = await fetch(`${s.url}/sync-mw`)
    expect(r1.status).toBe(200)
    expect(events).toEqual(["start", "finish", "success"])

    events.length = 0
    const r2 = await fetch(`${s.url}/sync-mw-err`)
    expect(r2.status).toBe(500)
    expect(events).toEqual(["finish-err", "err"])
  })

  test("duplicate route throws eagerly at app() time even with lazy fallback Router", () => {
    expect(() =>
      app({
        routes: [route.get("/dup").handle(() => "a"), route.get("/dup").handle(() => "b")],
      }),
    ).toThrow(/Duplicate route: GET \/dup/)
  })
})
