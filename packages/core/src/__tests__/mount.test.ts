/**
 * Runtime, security, sub-app composition, and fetch()/listen() parity tests for
 * `Hyper.all()`, `GroupBuilder.all()`, and WinterCG `Hyper.mount()`.
 */

import { describe, expect, test } from "bun:test"
import {
  GroupBuilder,
  Hyper,
  HyperError,
  STRICT_SECURITY,
  clientIp,
  setClientIp,
} from "../index.ts"
import type { HttpMethod } from "../types.ts"

const ALL_METHODS: readonly HttpMethod[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]

describe("Hyper.all() and GroupBuilder.all()", () => {
  test("matches all 7 HTTP methods through middleware, guards, and derive", async () => {
    const seen: string[] = []
    const grp = new GroupBuilder("/v1")
      .use(async ({ req, next }) => {
        seen.push(`group:${req.method}`)
        return next()
      })
      .all("/echo", ({ req }) => ({ method: req.method, scope: "group" }))
      .all("/ping", "pong")

    const app = new Hyper()
      .use(async ({ req, next }) => {
        seen.push(`app:${req.method}`)
        return next()
      })
      .all("/any/:id", ({ req, params }) => ({ method: req.method, id: params.id }))
      .use(grp)

    for (const method of ALL_METHODS) {
      const res = await app.fetch(new Request(`http://localhost/any/42`, { method }))
      expect(res.status).toBe(200)
      if (method !== "HEAD") {
        expect(await res.json()).toEqual({ method, id: "42" })
      }

      const gRes = await app.fetch(new Request(`http://localhost/v1/echo`, { method }))
      expect(gRes.status).toBe(200)
      if (method !== "HEAD") {
        expect(await gRes.json()).toEqual({ method, scope: "group" })
      }

      const pRes = await app.fetch(new Request(`http://localhost/v1/ping`, { method }))
      expect(pRes.status).toBe(200)
      if (method !== "HEAD") {
        expect(await pRes.text()).toBe("pong")
      }
    }
    expect(seen).toContain("app:POST")
    expect(seen).toContain("group:DELETE")
  })
})

describe("Hyper.mount() WinterCG Fetch interop", () => {
  test("supports function handlers and stateful { fetch } objects with prefix stripping", async () => {
    const fnHandler = (req: Request) => {
      const u = new URL(req.url)
      return Response.json({
        kind: "fn",
        method: req.method,
        pathname: u.pathname,
        search: u.search,
        header: req.headers.get("x-test"),
      })
    }

    const statefulObj = {
      tag: "better-auth-like",
      async fetch(req: Request) {
        const u = new URL(req.url)
        const body = req.method === "POST" ? await req.text() : ""
        return Response.json({
          tag: this.tag,
          method: req.method,
          pathname: u.pathname,
          search: u.search,
          body,
        })
      },
    }

    const app = new Hyper().mount("/fn", fnHandler).mount("/auth/", statefulObj)

    // Exact prefix, trailing slash, and deep paths all strip cleanly.
    const r1 = await app.fetch(
      new Request("http://localhost/fn?a=1", { headers: { "x-test": "ok" } }),
    )
    expect(await r1.json()).toEqual({
      kind: "fn",
      method: "GET",
      pathname: "/",
      search: "?a=1",
      header: "ok",
    })

    const r2 = await app.fetch(new Request("http://localhost/fn/"))
    expect(await r2.json()).toMatchObject({ pathname: "/" })

    const r3 = await app.fetch(new Request("http://localhost/fn/deep/nested?x=2"))
    expect(await r3.json()).toMatchObject({ pathname: "/deep/nested", search: "?x=2" })

    // Stateful { fetch } preserves `this` binding, method, and raw body stream.
    const r4 = await app.fetch(
      new Request("http://localhost/auth/sign-in?redirect=%2Fhome", {
        method: "POST",
        body: JSON.stringify({ email: "ada@example.com" }),
        headers: { "content-type": "application/json" },
      }),
    )
    expect(await r4.json()).toEqual({
      tag: "better-auth-like",
      method: "POST",
      pathname: "/sign-in",
      search: "?redirect=%2Fhome",
      body: JSON.stringify({ email: "ada@example.com" }),
    })
  })

  test("preserves percent-encoding without query/slash injection and prevents protocol-relative host override", async () => {
    const app = new Hyper().mount("/files", (req) => {
      const u = new URL(req.url)
      return Response.json({ origin: u.origin, pathname: u.pathname, search: u.search })
    })

    // %2F and %3F stay percent-encoded in pathname and never inject query params.
    const r1 = await app.fetch(new Request("http://localhost:3000/files/a%2Fb%3Fadmin=1?real=2"))
    expect(await r1.json()).toEqual({
      origin: "http://localhost:3000",
      pathname: "/a%2Fb%3Fadmin=1",
      search: "?real=2",
    })

    // Double slash after prefix collapses to a single leading slash (never protocol-relative //evil.com).
    const r2 = await app.fetch(new Request("http://localhost:3000/files//evil.com/pwn"))
    const body2 = (await r2.json()) as { origin: string; pathname: string }
    expect(body2.origin).toBe("http://localhost:3000")
    expect(body2.pathname).toBe("/evil.com/pwn")
  })

  test("supports stripPrefix: false, root '/' mount, and nested sub-app remounting", async () => {
    const sub = new Hyper().mount("/auth", (req) => {
      const u = new URL(req.url)
      return Response.json({ pathname: u.pathname, search: u.search })
    })

    const app = new Hyper()
      .use("/api", sub)
      .mount("/keep", (req) => Response.json({ pathname: new URL(req.url).pathname }), {
        stripPrefix: false,
      })

    const nestedExact = await app.fetch(new Request("http://localhost/api/auth"))
    expect(await nestedExact.json()).toEqual({ pathname: "/", search: "" })

    const nestedTrailing = await app.fetch(new Request("http://localhost/api/auth/"))
    expect(await nestedTrailing.json()).toEqual({ pathname: "/", search: "" })

    const nestedDeep = await app.fetch(
      new Request("http://localhost/api/auth/callback/github?code=1"),
    )
    expect(await nestedDeep.json()).toEqual({ pathname: "/callback/github", search: "?code=1" })

    const keep = await app.fetch(new Request("http://localhost/keep/v1/items"))
    expect(await keep.json()).toEqual({ pathname: "/keep/v1/items" })

    // Root mount acts as catch-all without losing exact "/".
    const rootApp = new Hyper().mount("/", (req) =>
      Response.json({ pathname: new URL(req.url).pathname }),
    )
    expect(await (await rootApp.fetch(new Request("http://localhost/"))).json()).toEqual({
      pathname: "/",
    })
    expect(await (await rootApp.fetch(new Request("http://localhost/a/b"))).json()).toEqual({
      pathname: "/a/b",
    })

    // Prefixed and sub-app mounted root ("/") mounts also match trailing slash "/api/".
    const prefixedRoot = new Hyper({ prefix: "/api" }).mount("/", (req) =>
      Response.json({ pathname: new URL(req.url).pathname }),
    )
    const parentWithRootSub = new Hyper().use("/api", rootApp)
    for (const candidate of [prefixedRoot, parentWithRootSub]) {
      expect(await (await candidate.fetch(new Request("http://localhost/api"))).json()).toEqual({
        pathname: "/",
      })
      expect(await (await candidate.fetch(new Request("http://localhost/api/"))).json()).toEqual({
        pathname: "/",
      })
      expect(await (await candidate.fetch(new Request("http://localhost/api/foo"))).json()).toEqual(
        {
          pathname: "/foo",
        },
      )
    }
  })

  test("enforces middleware/auth guards, bodyLimitBytes (413), error sanitization, server header stripping, and verified clientIp", async () => {
    let mountedCalls = 0
    const app = new Hyper({ security: STRICT_SECURITY })
      .use(async ({ req, next }) => {
        if (req.headers.get("x-block") === "1") {
          throw new HyperError({ status: 401, code: "unauthorized", message: "Blocked by app mw" })
        }
        return next()
      })
      .mount(
        "/ext",
        async (req) => {
          mountedCalls++
          const u = new URL(req.url)
          if (u.pathname === "/boom") {
            throw new Error("SECRET_DB_PASSWORD_LEAK")
          }
          if (u.pathname === "/ip") {
            return new Response(JSON.stringify({ ip: clientIp(req) }), {
              headers: {
                "content-type": "application/json",
                server: "Apache/2.4.58",
              },
            })
          }
          const text = await req.text()
          return Response.json({ size: text.length })
        },
        {
          bodyLimitBytes: 16,
          use: [
            async ({ req, next }) => {
              if (req.headers.get("x-mount-deny") === "1") {
                throw new HyperError({ status: 403, code: "forbidden", message: "Mount denied" })
              }
              return next()
            },
          ],
        },
      )

    // App-level and mount-level guards short-circuit BEFORE mounted handler runs.
    const blocked1 = await app.fetch(
      new Request("http://localhost/ext/ip", { headers: { "x-block": "1" } }),
    )
    expect(blocked1.status).toBe(401)
    const blocked2 = await app.fetch(
      new Request("http://localhost/ext/ip", { headers: { "x-mount-deny": "1" } }),
    )
    expect(blocked2.status).toBe(403)
    expect(mountedCalls).toBe(0)

    // bodyLimitBytes enforced on declared Content-Length AND streamed body without Content-Length.
    const overDeclared = await app.fetch(
      new Request("http://localhost/ext/upload", {
        method: "POST",
        body: "x".repeat(32),
        headers: { "content-length": "32" },
      }),
    )
    expect(overDeclared.status).toBe(413)

    const overStream = await app.fetch(
      new Request("http://localhost/ext/upload", {
        method: "POST",
        body: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("y".repeat(32)))
            c.close()
          },
        }),
      }),
    )
    expect(overStream.status).toBe(413)

    const underLimit = await app.fetch(
      new Request("http://localhost/ext/upload", { method: "POST", body: "ok" }),
    )
    expect(underLimit.status).toBe(200)
    expect(await underLimit.json()).toEqual({ size: 2 })

    // OPTIONS requests with oversized bodies also enforce bodyLimitBytes on mounted routes.
    const overOptions = await app.fetch(
      new Request("http://localhost/ext/upload", { method: "OPTIONS", body: "z".repeat(64) }),
    )
    expect(overOptions.status).toBe(413)

    // Non-HyperError exceptions are sanitized (500 without leaking raw message).
    const boom = await app.fetch(new Request("http://localhost/ext/boom"))
    expect(boom.status).toBe(500)
    expect(await boom.text()).not.toContain("SECRET_DB_PASSWORD_LEAK")

    // Security headers applied, server header stripped, verified clientIp propagated (never trusting X-Forwarded-For).
    const ipReq = new Request("http://localhost/ext/ip", {
      headers: { "x-forwarded-for": "1.2.3.4" },
    })
    setClientIp(ipReq, "198.51.100.7")
    const ipRes = await app.fetch(ipReq)
    expect(ipRes.status).toBe(200)
    expect(await ipRes.json()).toEqual({ ip: "198.51.100.7" })
    expect(ipRes.headers.get("server")).toBeNull()
    expect(ipRes.headers.get("x-content-type-options")).toBe("nosniff")
  })

  test("validates prefix & handler at registration time and defaults meta.internal to true", () => {
    const okFn = () => new Response("ok")
    expect(() => new Hyper().mount("", okFn)).toThrow(/prefix/)
    expect(() => new Hyper().mount("auth", okFn)).toThrow(/prefix/)
    expect(() => new Hyper().mount("/auth/*", okFn)).toThrow(/static path/)
    expect(() => new Hyper().mount("/auth/:id", okFn)).toThrow(/static path/)
    expect(() => new Hyper().mount("/auth?x=1", okFn)).toThrow(/static path/)
    expect(() => new Hyper().mount("/auth", null as never)).toThrow(/handler/)

    const builtDefault = new Hyper().mount("/auth", okFn).build()
    expect(builtDefault.routeList.every((r) => r.meta.internal === true)).toBe(true)

    const builtPublic = new Hyper().mount("/auth", okFn, { meta: { internal: false } }).build()
    expect(builtPublic.routeList.every((r) => r.meta.internal === false)).toBe(true)
  })

  test("app.fetch() and .listen() stay in strict parity for mounted routes, static overrides, and shadowed params", async () => {
    const app = new Hyper()
      .get("/auth/health", () => ({ ok: true, source: "hyper-static" }))
      .get("/:section/info", ({ params }) => ({ section: params.section, source: "hyper-param" }))
      .mount(
        "/auth",
        (req) =>
          new Response(JSON.stringify({ source: "mounted", path: new URL(req.url).pathname }), {
            headers: { "content-type": "application/json", server: "LeakServer/1.0" },
          }),
      )

    const srv = app.listen({ port: 0, hostname: "127.0.0.1" })
    const baseUrl = `http://127.0.0.1:${srv.server!.port}`
    try {
      const cases = [
        "/auth",
        "/auth/",
        "/auth/health",
        "/auth/info",
        "/auth/deep/path",
        "/billing/info",
      ]
      for (const path of cases) {
        const fRes = await app.fetch(new Request(`http://127.0.0.1${path}`))
        const lRes = await fetch(`${baseUrl}${path}`)
        expect(lRes.status).toBe(fRes.status)
        expect(await lRes.json()).toEqual(await fRes.json())
        expect(lRes.headers.get("server")).toBeNull()
        expect(lRes.headers.get("x-content-type-options")).toBe(
          fRes.headers.get("x-content-type-options"),
        )
      }
    } finally {
      await srv.close(false)
    }
  })
})
