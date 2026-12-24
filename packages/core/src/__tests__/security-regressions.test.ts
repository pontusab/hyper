/**
 * One test per vulnerability found in the December 2026 audit. Anything that depends on
 * native routing runs against a real server: `app.fetch()` hid some of these.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test"
import {
  Hyper,
  HyperError,
  type HyperPlugin,
  type Middleware,
  app,
  clientIp,
  file,
  group,
  invoke,
  redirect,
  requestPathname,
  route,
  setClientIp,
  timingSafeEqualStr,
  sse,
} from "../index.ts"

const auth: Middleware = ({ req, next }) =>
  req.headers.get("x-token") === "good" ? next() : new Response("denied", { status: 401 })

let running: Hyper | undefined
function serve(a: Hyper): string {
  running = a.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
  return `http://127.0.0.1:${running.server!.port}`
}
afterEach(async () => {
  await running?.close(false)
  running = undefined
})

/** `fetch()` normalizes URLs, so send the request target exactly as given. */
async function rawGet(base: string, target: string, headers = ""): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>()
  let out = ""
  await Bun.connect({
    hostname: "127.0.0.1",
    port: Number(new URL(base).port),
    socket: {
      open: (s) =>
        void s.write(`GET ${target} HTTP/1.1\r\nHost: x\r\n${headers}Connection: close\r\n\r\n`),
      data: (_s, d) => void (out += d.toString()),
      close: () => resolve(out),
    },
  })
  return promise
}

describe("unhandled errors", () => {
  test("the client gets a generic 500 and the original is logged", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const secret = "connect failed: postgres://admin:hunter2@db.internal"
    const a = new Hyper()
      .get("/sync", () => {
        throw new Error(secret)
      })
      .get("/async", async () => {
        throw new Error(secret)
      })
      .post("/body", () => {
        throw new Error(secret)
      })
    const base = serve(a)
    for (const res of [
      await fetch(`${base}/sync`),
      await fetch(`${base}/async`),
      await fetch(`${base}/body`, { method: "POST", body: "{}" }),
      await a.fetch(new Request("http://local/sync")),
    ]) {
      expect(res.status).toBe(500)
      expect(await res.text()).not.toContain("hunter2")
    }
    expect(logged).toHaveBeenCalledTimes(4)
    expect(String(logged.mock.calls[0]![1])).toContain("hunter2")
    logged.mockRestore()
  })

  test("HyperError messages still reach the client and aren't logged", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const a = new Hyper().get("/", () => {
      throw new HyperError({ status: 409, message: "Email is taken." })
    })
    const res = await a.fetch(new Request("http://local/"))
    expect(res.status).toBe(409)
    expect(await res.text()).toContain("Email is taken.")
    expect(logged).not.toHaveBeenCalled()
    logged.mockRestore()
  })

  test("a plugin that reports errors turns off core's own logging", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const seen: unknown[] = []
    const reporter: HyperPlugin = {
      name: "reporter",
      reportsErrors: true,
      request: { onError: ({ error }) => void seen.push(error) },
    }
    const boom = new Error("boom")
    const a = new Hyper().use(reporter).get("/", () => {
      throw boom
    })
    expect((await a.fetch(new Request("http://local/"))).status).toBe(500)
    expect(seen).toEqual([boom])
    expect(logged).not.toHaveBeenCalled()
    logged.mockRestore()
  })
})

describe("middleware can't be skipped", () => {
  test("static responses behind middleware require it, natively too", async () => {
    const res = (): Response => new Response("secret")
    const a = new Hyper()
      .get("/open", "public")
      .use(route.get("/on-route").use(auth).staticResponse(res()))
      .use(group("/group").use(auth).add(route.get("/x").staticResponse(res())))
      .use(auth)
      .get("/string", "secret")
      .use(route.get("/mounted").staticResponse(res()))
    const base = serve(a)
    for (const path of ["/on-route", "/group/x", "/string", "/mounted"]) {
      expect((await fetch(base + path)).status, path).toBe(401)
      expect(await (await fetch(base + path, { headers: { "x-token": "good" } })).text()).toBe(
        "secret",
      )
    }
    expect(await (await fetch(`${base}/open`)).text()).toBe("public")
    expect(a.routes["/open"]).toHaveProperty("GET", expect.any(Response))
  })

  test("static responses run plugin hooks", async () => {
    const a = new Hyper()
      .use({
        name: "guard",
        request: {
          before: () => {
            throw new HyperError({ status: 403, message: "no" })
          },
        },
      })
      .get("/", "secret")
    expect((await fetch(serve(a))).status).toBe(403)
  })

  test("app middleware runs outside route middleware", async () => {
    const order: string[] = []
    const mark =
      (name: string): Middleware =>
      ({ next }) => {
        order.push(name)
        return next()
      }
    const a = new Hyper()
      .use(mark("app-1"))
      .use(mark("app-2"))
      .get("/", { use: [mark("route")] }, () => "ok")
    await a.fetch(new Request("http://local/"))
    expect(order).toEqual(["app-1", "app-2", "route"])
  })

  test("group middleware runs in the order it was added", async () => {
    const order: string[] = []
    const mark =
      (name: string): Middleware =>
      ({ next }) => {
        order.push(name)
        return next()
      }
    const g = group()
      .use(mark("first"))
      .add(route.get("/").handle(() => "ok"))
      .use(mark("second"))
    await app({ groups: [g] }).fetch(new Request("http://local/"))
    expect(order).toEqual(["first", "second"])
  })
})

describe("the fallback router agrees with Bun's", () => {
  const guard: HyperPlugin = {
    name: "guard",
    request: {
      preRoute: ({ req }) =>
        requestPathname(req) === "/admin" ? new Response("denied", { status: 401 }) : undefined,
    },
  }

  test("a path guard can't be dodged with a trailing slash or fragment", async () => {
    // The wildcard is what used to send unmatched paths through the lenient trie.
    const a = new Hyper()
      .use(guard)
      .get("/admin", () => "secret")
      .get("/files/*", () => "file")
    const base = serve(a)
    for (const target of ["/admin", "/admin/", "/admin#x", "/admin/#x", "/x/../admin", "//admin"]) {
      expect(await rawGet(base, target), target).not.toContain("secret")
    }
  })

  test("trailing slashes only match routes that declare one", async () => {
    const a = new Hyper()
      .get("/users/:id", ({ params }) => params.id)
      .get("/docs/:page/", ({ params }) => `slash ${params.page}`)
      .get("/files/*", () => "file")
    const get = async (path: string) => a.fetch(new Request(`http://local${path}`))
    expect((await get("/users/1")).status).toBe(200)
    expect((await get("/users/1/")).status).toBe(404)
    expect((await get("/users/")).status).toBe(404)
    expect(await (await get("/docs/intro/")).text()).toBe("slash intro")
    expect((await get("/files/a/")).status).toBe(200)
  })

  test("malformed percent escapes don't crash wildcard or mixed routes", async () => {
    const a = new Hyper()
      .get("/files/*", ({ params }) => (params as Record<string, string>)["*"]!)
      .get("/r/:name.json", ({ params }) => params.name)
    const base = serve(a)
    expect(await rawGet(base, "/files/%zz")).toContain("200 OK")
    expect(await rawGet(base, "/r/%zz.json")).toContain("200 OK")
  })
})

describe("invoke()", () => {
  test("path params can't move the request to another route", async () => {
    const a = new Hyper()
      .get("/users/:id/profile", () => "mine")
      .get("/profile", { meta: { internal: true } }, () => "internal")
    for (const id of ["..", ".", ""]) {
      await expect(
        invoke(a, { method: "GET", path: "/users/:id/profile", params: { id } }),
      ).rejects.toThrow("Path param")
    }
  })
})

describe("body limits", () => {
  test("apply to every content type", async () => {
    const a = new Hyper({ security: { bodyLimitBytes: 1000 } }).post("/", () => "ok")
    const form = new FormData()
    form.set("file", new Blob(["x".repeat(5000)]))
    const small = new FormData()
    small.set("a", "b")
    const send = async (body: BodyInit, type?: string) =>
      a.fetch(
        new Request("http://local/", {
          method: "POST",
          body,
          ...(type && { headers: { "content-type": type } }),
        }),
      )
    expect((await send(form)).status).toBe(413)
    expect((await send("x".repeat(5000), "application/octet-stream")).status).toBe(413)
    expect((await send(small)).status).toBe(200)
    expect((await send("not multipart", "multipart/form-data; boundary=x")).status).toBe(400)
  })
})

describe("clientIp()", () => {
  test("uses the socket and ignores headers by default", async () => {
    const a = new Hyper()
      .get("/", ({ req }) => ({ ip: clientIp(req) }))
      .get("/w/*", ({ req }) => ({ ip: clientIp(req) }))
      .post("/", ({ req }) => ({ ip: clientIp(req) }))
    const base = serve(a)
    const headers = { "x-forwarded-for": "6.6.6.6", "x-real-ip": "6.6.6.6" }
    for (const res of [
      await fetch(base, { headers }),
      await fetch(`${base}/w/x`, { headers }),
      await fetch(base, { method: "POST", body: "{}", headers }),
    ]) {
      expect(await res.json()).toEqual({ ip: "127.0.0.1" })
    }
  })

  test("reads X-Forwarded-For from the right, one entry per trusted proxy", () => {
    const req = new Request("http://local/", {
      headers: { "x-forwarded-for": "6.6.6.6, 2.2.2.2, 10.0.0.1" },
    })
    setClientIp(req, "10.0.0.2")
    expect(clientIp(req)).toBe("10.0.0.2")
    expect(clientIp(req, { trustedProxies: 1 })).toBe("10.0.0.1")
    expect(clientIp(req, { trustedProxies: 2 })).toBe("2.2.2.2")
    expect(clientIp(req, { trustedProxies: 9 })).toBe("10.0.0.2")
    expect(clientIp(new Request("http://local/"))).toBeNull()
  })
})

test("sse() strips line breaks from id and event", async () => {
  async function* events() {
    yield { id: "1\ndata: forged", event: "a\r\nevent: b", data: "x\ry" }
  }
  expect(await sse(events()).text()).toBe(
    "id: 1data: forged\nevent: aevent: b\ndata: x\ndata: y\n\n",
  )
})

describe("composition and re-entrant dispatch", () => {
  test(".router() does not publish unprefixed or unprotected duplicates under listen()", async () => {
    const a = new Hyper({ prefix: "/api" }).use(auth).router({
      admin: {
        secret: route.get("/secret").handle(() => "top-secret"),
      },
    })
    const base = serve(a)
    // Unprefixed path must not exist.
    expect((await fetch(`${base}/secret`)).status).toBe(404)
    // Prefixed path must enforce app middleware.
    expect((await fetch(`${base}/api/secret`)).status).toBe(401)
    expect(
      await (await fetch(`${base}/api/secret`, { headers: { "x-token": "good" } })).text(),
    ).toBe("top-secret")
  })

  test("mounted sub-apps enforce .derive() guards and scoped plugin hooks under listen()", async () => {
    const sub = new Hyper()
      .derive(({ req }) => {
        if (req.headers.get("x-token") !== "good") {
          throw new HyperError({ status: 401, message: "unauthorized" })
        }
        return { user: "alice" }
      })
      .use({
        name: "sub-guard",
        request: {
          before: ({ req }) => {
            if (req.headers.get("x-blocked") === "1") {
              throw new HyperError({ status: 429, message: "slow down" })
            }
          },
        },
      })
      .get("/me", ({ ctx }) => ({ user: (ctx as unknown as { user: string }).user }))

    const root = new Hyper().use("/v1", sub)
    const base = serve(root)

    expect((await fetch(`${base}/v1/me`)).status).toBe(401)
    expect(
      (await fetch(`${base}/v1/me`, { headers: { "x-token": "good", "x-blocked": "1" } })).status,
    ).toBe(429)
    expect(await (await fetch(`${base}/v1/me`, { headers: { "x-token": "good" } })).json()).toEqual(
      { user: "alice" },
    )
  })

  test("mounted sub-apps fail closed on root-only config", () => {
    const withPreRoute = new Hyper().use({
      name: "cors-like",
      request: { preRoute: () => undefined },
    })
    expect(() => new Hyper().use("/api", withPreRoute)).toThrow(/app-wide hooks/)

    const withSecurity = new Hyper({ security: { bodyLimitBytes: 128 } })
    expect(() => new Hyper().use("/api", withSecurity)).toThrow(/security/)
  })

  test("calling next() twice never skips intermediate auth across chain lengths 2..4", async () => {
    for (const extra of [0, 1, 2]) {
      let authRuns = 0
      const retry: Middleware = async ({ next }) => {
        const first = await next()
        return first instanceof Response && first.status === 401 ? next() : first
      }
      const noop: Middleware = ({ next }) => next()
      const strictAuth: Middleware = () => {
        authRuns++
        return new Response("denied", { status: 401 })
      }
      const chain: Middleware[] = [retry]
      for (let i = 0; i < extra; i++) chain.push(noop)
      chain.push(strictAuth)

      const a = new Hyper().get("/x", { use: chain }, () => "leaked")
      const base = serve(a)
      const res = await fetch(`${base}/x`)
      expect(res.status, `extra=${extra}`).toBe(401)
      expect(await res.text(), `extra=${extra}`).toBe("denied")
      expect(authRuns, `extra=${extra}`).toBe(2)
      await running?.close(false)
      running = undefined
    }
  })
})

describe("boundary hardening", () => {
  test("deeply nested JSON is rejected with 400 under both fetch() and listen()", async () => {
    const a = new Hyper().post("/echo", ({ body }) => ({ ok: body !== undefined }))
    const base = serve(a)
    const allowed64 = `${"[".repeat(64)}1${"]".repeat(64)}`
    const tooDeep65 = `${"[".repeat(65)}1${"]".repeat(65)}`
    const stackKiller = `${'{"a":'.repeat(50_000)}1${"}".repeat(50_000)}`
    const bracketsInString = JSON.stringify({ note: "[".repeat(200) })

    for (const send of [
      (body: string) =>
        a.fetch(
          new Request("http://local/echo", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          }),
        ),
      (body: string) =>
        fetch(`${base}/echo`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
    ]) {
      expect((await send(allowed64)).status).toBe(200)
      expect((await send(bracketsInString)).status).toBe(200)
      const r65 = await send(tooDeep65)
      expect(r65.status).toBe(400)
      expect(await r65.text()).toContain("json_too_deep")
      const killer = await send(stackKiller)
      expect(killer.status).toBe(400)
      expect(await killer.text()).toContain("json_too_deep")
    }
  })

  test("malformed Content-Length never drops bodies or bypasses bodyLimitBytes", async () => {
    const a = new Hyper({ security: { bodyLimitBytes: 16 } }).post("/echo", ({ body }) => ({
      got: body,
    }))
    for (const cl of ["", "-1", "1e2", "0"]) {
      const small = await a.fetch(
        new Request("http://local/echo", {
          method: "POST",
          headers: { "content-type": "application/json", "content-length": cl },
          body: '{"a":1}',
        }),
      )
      expect(small.status, `small cl=${JSON.stringify(cl)}`).toBe(200)
      expect(await small.json()).toEqual({ got: { a: 1 } })

      const big = await a.fetch(
        new Request("http://local/echo", {
          method: "POST",
          headers: { "content-type": "application/json", "content-length": cl },
          body: JSON.stringify({ x: "a".repeat(64) }),
        }),
      )
      expect(big.status, `big cl=${JSON.stringify(cl)}`).toBe(413)
    }
  })

  test("query parsing strips prototype-chain keys", async () => {
    const a = new Hyper().get("/q", ({ query }) => ({
      keys: Object.keys(query),
      ok: query.ok,
    }))
    const res = await a.fetch(
      new Request("http://local/q?__proto__=x&constructor=y&prototype=z&ok=1"),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ keys: ["ok"], ok: "1" })
  })

  test("file() rejects null bytes and redirect() rejects CRLF header injection", async () => {
    expect(() => file("uploads/report.pdf\0.png")).toThrow(/null bytes/)
    expect(() => redirect("https://example.com\r\nSet-Cookie: evil=1")).toThrow(
      /control characters/,
    )
    expect(() => redirect("/safe\nHeader: x")).toThrow(/control characters/)
    const a = new Hyper().get("/r", ({ query }) => redirect(String(query.to ?? "/")))
    const bad = await a.fetch(new Request("http://local/r?to=https://a.test%0d%0aX-Injected:1"))
    expect(bad.status).toBe(400)
  })

  test("timingSafeEqualStr handles multi-byte UTF-8 inputs of equal UTF-16 length without throwing", () => {
    expect(timingSafeEqualStr("éa", "aa")).toBe(false)
    expect(timingSafeEqualStr("éa", "éa")).toBe(true)
    expect(timingSafeEqualStr("secret", "secret")).toBe(true)
    expect(timingSafeEqualStr("secret", "secreX")).toBe(false)
  })

  test("static string shorthand respects security: { headers: false }", async () => {
    const a = new Hyper({ security: { headers: false } }).get("/hi", "hello")
    const res = await a.fetch(new Request("http://local/hi"))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("hello")
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8")
    expect(res.headers.get("x-content-type-options")).toBeNull()
  })
})
