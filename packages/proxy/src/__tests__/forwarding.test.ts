import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { gzipSync } from "node:zlib"
import { Hyper } from "@hyper/core"
import { proxy } from "../index.ts"

let upstream: ReturnType<typeof Bun.serve>
let target = ""
beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/gzip") {
        return new Response(gzipSync("hello"), { headers: { "content-encoding": "gzip" } })
      }
      if (url.pathname === "/cookies") {
        const headers = new Headers({ connection: "x-internal", "x-internal": "1" })
        headers.append("set-cookie", "a=1")
        headers.append("set-cookie", "b=2")
        return new Response("ok", { headers })
      }
      if (url.pathname === "/redirect") return Response.redirect("http://elsewhere.test/", 302)
      if (url.pathname === "/slow") await Bun.sleep(500)
      if (url.pathname === "/form") {
        const form = await req.formData()
        return Response.json({
          name: form.get("name"),
          file: await (form.get("file") as File).text(),
        })
      }
      return Response.json({
        method: req.method,
        path: url.pathname,
        search: url.search,
        body: await req.text(),
        headers: Object.fromEntries(req.headers),
      })
    },
  })
  target = `http://localhost:${upstream.port}`
})
afterAll(() => upstream.stop(true))

const send = (
  app: { fetch: (r: Request) => Response | Promise<Response> },
  path: string,
  init?: RequestInit,
) => app.fetch(new Request(`http://public.test${path}`, init))
const json = async (r: Response | Promise<Response>) =>
  (await (await r).json()) as Record<string, any>

describe("forwarding from a route handler", () => {
  const app = () => {
    const forward = proxy({ target })
    return new Hyper()
      .post("/echo", ({ req, body }) => forward(req, body))
      .post("/form", ({ req, body }) => forward(req, body))
      .post("/forgot", ({ req }) => forward(req))
      .get("/echo", ({ req }) => forward(req))
  }

  test("sends the body core has already read", async () => {
    for (const [type, body] of [
      ["application/json", '{"a":[1,"é"]}'],
      ["application/json", '"just a string"'],
      ["text/plain", "héllo"],
      ["application/x-www-form-urlencoded", "a=1&b=x+y"],
      ["application/octet-stream", "raw"],
    ] as const) {
      const out = await json(
        send(app(), "/echo", { method: "POST", body, headers: { "content-type": type } }),
      )
      expect(out.body, type).toBe(body)
      expect(out.headers["content-type"], type).toStartWith(type)
    }
  })

  test("sends uploads with a working boundary", async () => {
    const form = new FormData()
    form.set("name", "report")
    form.set("file", new File(["contents"], "a.txt"))
    expect(await json(send(app(), "/form", { method: "POST", body: form }))).toEqual({
      name: "report",
      file: "contents",
    })
  })

  test("GET works without a body, and a forgotten body is an error, not an empty request", async () => {
    expect((await json(send(app(), "/echo?q=1"))).search).toBe("?q=1")
    const original = console.error
    const logged: unknown[] = []
    console.error = (...args) => void logged.push(...args)
    try {
      const res = await send(app(), "/forgot", {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json" },
      })
      expect(res.status).toBe(500)
    } finally {
      console.error = original
    }
    expect(logged.map(String).join()).toContain("forward(req, body)")
  })
})

describe("proxy({ prefix })", () => {
  const app = (config = {}) => new Hyper().use(proxy({ prefix: "/api", target, ...config }))

  test("streams the exact bytes, query and method through", async () => {
    const out = await json(
      send(app(), "/api/x%20y?a=1&a=2", { method: "PUT", body: '{ "spaced":  1 }' }),
    )
    expect(out).toMatchObject({
      method: "PUT",
      path: "/api/x%20y",
      search: "?a=1&a=2",
      body: '{ "spaced":  1 }',
    })
  })

  test("only matches whole segments", async () => {
    expect((await send(app(), "/apiary")).status).toBe(404)
    expect((await send(app(), "/api")).status).toBe(200)
  })

  test("a path can't leave the target's origin", async () => {
    const strip = app({ stripPrefix: true })
    for (const path of ["/api//evil.test/x", "/api/@evil.test", "/api/\\evil.test"]) {
      const out = await json(send(strip, path))
      expect(out.headers.host, path).toBe(`localhost:${upstream.port}`)
    }
  })

  test("drops forwarding headers a client made up, unless told to trust them", async () => {
    const headers = { "x-forwarded-for": "1.2.3.4", "x-real-ip": "1.2.3.4", forwarded: "for=1" }
    const out = (await json(send(app(), "/api/a", { headers }))).headers
    expect(out["x-forwarded-for"]).toBeUndefined()
    expect(out["x-real-ip"]).toBeUndefined()
    expect(out.forwarded).toBeUndefined()
    expect(out["x-forwarded-host"]).toBe("public.test")
    const trusted = await json(send(app({ trustForwardedHeaders: true }), "/api/a", { headers }))
    expect(trusted.headers["x-forwarded-for"]).toBe("1.2.3.4")
  })

  test("drops headers named by Connection, in both directions", async () => {
    const out = await json(
      send(app(), "/api/a", { headers: { connection: "x-secret", "x-secret": "1" } }),
    )
    expect(out.headers["x-secret"]).toBeUndefined()
    const res = await send(app({ stripPrefix: true }), "/api/cookies")
    expect(res.headers.get("x-internal")).toBeNull()
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"])
  })

  test("compressed responses arrive readable, and redirects go to the client", async () => {
    const strip = app({ stripPrefix: true })
    expect(await (await send(strip, "/api/gzip")).text()).toBe("hello")
    const redirect = await send(strip, "/api/redirect")
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get("location")).toBe("http://elsewhere.test/")
  })

  test("a slow upstream is a 504", async () => {
    const res = await send(app({ stripPrefix: true, timeoutMs: 20 }), "/api/slow")
    expect(res.status).toBe(504)
  })

  test("path traversal cannot escape a path-scoped target basePath", async () => {
    let hitUpstream = false
    const scoped = new Hyper().use(
      proxy({
        prefix: "/api",
        stripPrefix: true,
        target: `http://localhost:${upstream.port}/v2`,
        rewritePath: (p) => p,
        fetcher: async (url, init) => {
          hitUpstream = true
          return fetch(url, init)
        },
      }),
    )
    // Calling rewritePath with traversal outside /v2 must fail closed with 502.
    const escaping = new Hyper().use(
      proxy({
        prefix: "/api",
        target: `http://localhost:${upstream.port}/v2`,
        rewritePath: () => "/../../admin/secrets",
        fetcher: async (url, init) => {
          hitUpstream = true
          return fetch(url, init)
        },
      }),
    )
    const blocked = await escaping.fetch(new Request("http://public.test/api/users"))
    expect(blocked.status).toBe(502)
    expect(await blocked.json()).toEqual({ error: "bad_gateway", code: "origin_mismatch" })
    expect(hitUpstream).toBe(false)

    // Legitimate path inside /v2 still forwards normally.
    const ok = await scoped.fetch(new Request("http://public.test/api/items"))
    expect(ok.status).toBe(200)
    expect(hitUpstream).toBe(true)
    expect(((await ok.json()) as { path: string }).path).toBe("/v2/items")

    // Percent-encoded slashes and backslashes in incoming URLs must be rejected with 502.
    hitUpstream = false
    for (const encoded of ["/api/..%2fadmin", "/api/foo%5cbar"]) {
      const res = await scoped.fetch(new Request(`http://public.test${encoded}`))
      expect(res.status, encoded).toBe(502)
    }
    // Percent-encoded dot segments from rewritePath must also be rejected with 502.
    for (const rewritten of ["/%2e%2e/admin", "/foo/%2e%2e/admin", "/%2e/admin"]) {
      const forward = proxy({
        target: `http://localhost:${upstream.port}/v2`,
        rewritePath: () => rewritten,
        fetcher: async (url, init) => {
          hitUpstream = true
          return fetch(url, init)
        },
      })
      const res = await forward(new Request("http://public.test/items"))
      expect(res.status, rewritten).toBe(502)
    }
    expect(hitUpstream).toBe(false)
  })

  test("strips spoofed forwarding headers even when forwardedHeaders is false and strips upstream server header", async () => {
    let seenHeaders: Headers | null = null
    const forward = proxy({
      target: "https://upstream.local",
      forwardedHeaders: false,
      fetcher: async (_url, init) => {
        seenHeaders = new Headers(init?.headers)
        return new Response("ok", { headers: { server: "nginx/1.25.0", "x-ok": "1" } })
      },
    })
    const res = await forward(
      new Request("http://public.test/test", {
        headers: {
          "x-forwarded-for": "1.2.3.4",
          "x-forwarded-host": "evil.test",
          "x-real-ip": "1.2.3.4",
          forwarded: "for=1.2.3.4",
        },
      }),
    )
    expect(seenHeaders!.get("x-forwarded-for")).toBeNull()
    expect(seenHeaders!.get("x-forwarded-host")).toBeNull()
    expect(seenHeaders!.get("x-real-ip")).toBeNull()
    expect(seenHeaders!.get("forwarded")).toBeNull()
    expect(res.headers.get("server")).toBeNull()
    expect(res.headers.get("x-ok")).toBe("1")
  })

  test("blocks encoded path traversal on prefix-scoped proxy even when target has no base path and stripPrefix is false", async () => {
    let hitUpstream = false
    const app = new Hyper().use(
      proxy({
        prefix: "/api/public",
        target: "https://internal.service",
        fetcher: async () => {
          hitUpstream = true
          return new Response("secret")
        },
      }),
    )

    for (const bad of [
      "http://public.test/api/public/..%2f..%2fadmin",
      "http://public.test/api/public/..%5c..%5cadmin",
      "http://public.test/api/public/%2e%2e%2fadmin",
    ]) {
      const res = await app.fetch(new Request(bad))
      expect(res.status, bad).toBe(502)
    }
    expect(hitUpstream).toBe(false)
  })
})
