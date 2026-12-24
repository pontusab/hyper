/**
 * Method handling must be the same in-process (`app.fetch`) and on a live server, where
 * Bun's native router picks the handler.
 */

import { afterAll, describe, expect, spyOn, test } from "bun:test"
import {
  Hyper,
  type HyperPlugin,
  HyperError,
  acceptsEncoding,
  invoke,
  ok,
  route,
} from "../index.ts"

const servers: { stop(force?: boolean): unknown }[] = []
afterAll(() => {
  for (const s of servers) s.stop(true)
})

type Send = (path: string, init?: RequestInit) => Promise<Response>

function both(name: string, build: () => Hyper, run: (send: Send) => Promise<void>): void {
  test(`${name} (in-process)`, async () => {
    const a = build()
    await run(async (path, init) => a.fetch(new Request(`http://local${path}`, init)))
  })
  test(`${name} (live server)`, async () => {
    const a = build().build()
    const s = Bun.serve({ port: 0, routes: a.routes as never, fetch: a.fetch })
    servers.push(s)
    await run((path, init) => fetch(`http://localhost:${s.port}${path}`, init))
  })
}

const noop: HyperPlugin = { name: "noop", request: { preRoute: () => undefined } }

describe("unsupported methods", () => {
  for (const [label, plugin] of [
    ["no plugins", null],
    ["a preRoute plugin", noop],
  ] as const) {
    const make = (): Hyper => (plugin ? new Hyper().use(plugin) : new Hyper()) as Hyper

    both(
      `405 with Allow, ${label}`,
      () =>
        make()
          .get("/items", () => ok([]))
          .post("/items", () => ok({}))
          .put("/items/:id", () => ok({})) as unknown as Hyper,
      async (send) => {
        const res = await send("/items", { method: "DELETE" })
        expect(res.status).toBe(405)
        expect(res.headers.get("allow")).toBe("GET, HEAD, POST, OPTIONS")
        expect(res.headers.get("x-content-type-options")).toBe("nosniff")
        expect(await res.json()).toMatchObject({
          error: { status: 405, code: "method_not_allowed" },
        })
        const param = await send("/items/1")
        expect(param.status).toBe(405)
        expect(param.headers.get("allow")).toBe("PUT, OPTIONS")
        expect((await send("/nope", { method: "DELETE" })).status).toBe(404)
      },
    )

    both(
      `OPTIONS lists the methods, ${label}`,
      () => make().get("/items", () => ok([])) as unknown as Hyper,
      async (send) => {
        const res = await send("/items", { method: "OPTIONS" })
        expect(res.status).toBe(204)
        expect(res.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
        expect((await send("/nope", { method: "OPTIONS" })).status).toBe(404)
      },
    )

    both(
      `a static text route only answers its own method, ${label}`,
      () => make().get("/s", "text") as unknown as Hyper,
      async (send) => {
        expect(await (await send("/s")).text()).toBe("text")
        expect((await send("/s", { method: "HEAD" })).status).toBe(200)
        expect((await send("/s", { method: "DELETE" })).status).toBe(405)
      },
    )

    both(
      `a more specific path doesn't hide a route that has the method, ${label}`,
      () =>
        make()
          .get("/users/me", () => ok({ me: true }))
          .delete("/users/:id", ({ params }) => ok({ deleted: params.id }))
          .get("/files/list", () => ok([]))
          .post("/files/*", () => ok({ wild: true })) as unknown as Hyper,
      async (send) => {
        expect(await (await send("/users/me")).json()).toEqual({ me: true })
        const del = await send("/users/me", { method: "DELETE" })
        expect(del.status).toBe(200)
        expect(await del.json()).toEqual({ deleted: "me" })
        const wild = await send("/files/list", { method: "POST" })
        expect(await wild.json()).toEqual({ wild: true })
        const none = await send("/users/me", { method: "PATCH" })
        expect(none.headers.get("allow")).toBe("GET, HEAD, DELETE, OPTIONS")
      },
    )

    both(
      `a path that only leads to other routes doesn't block a param, ${label}`,
      () =>
        make()
          .get("/users/me/posts", () => ok([]))
          .get("/users/:id", ({ params }) => ok({ id: params.id })) as unknown as Hyper,
      async (send) => {
        expect(await (await send("/users/me")).json()).toEqual({ id: "me" })
        expect((await send("/users/me/posts")).status).toBe(200)
        expect((await send("/users/other/posts")).status).toBe(404)
      },
    )
  }

  test("an explicit OPTIONS route wins", async () => {
    const a = new Hyper()
      .use(route.options("/x").handle(() => ok({ mine: true })))
      .get("/x", () => ok({}))
    const res = await a.fetch(new Request("http://local/x", { method: "OPTIONS" }))
    expect(await res.json()).toEqual({ mine: true })
  })
})

describe("onResponse", () => {
  const stamp: HyperPlugin = {
    name: "stamp",
    request: {
      onResponse: ({ req, res }) => {
        res.headers.append("x-seen", req.method)
      },
    },
  }

  both(
    "runs exactly once for every kind of response",
    () =>
      new Hyper()
        .use(stamp)
        .get("/ok", () => ok({}))
        .get("/text", "static")
        .get("/async", async () => {
          await Bun.sleep(1)
          return ok({})
        })
        .get("/throws", () => {
          throw new HyperError({ status: 418, message: "teapot" })
        })
        .get("/crash", () => {
          throw new Error("boom")
        })
        .get("/redirect", () => Response.redirect("http://local/ok", 302))
        .post("/body", () => ok({})) as unknown as Hyper,
    async (send) => {
      const quiet = spyOn(console, "error").mockImplementation(() => {})
      const cases: [string, number, RequestInit?][] = [
        ["/ok", 200],
        ["/text", 200],
        ["/text", 200],
        ["/async", 200],
        ["/throws", 418],
        ["/crash", 500],
        ["/redirect", 302],
        ["/missing", 404],
        ["/ok", 405, { method: "DELETE" }],
        [
          "/body",
          400,
          { method: "POST", body: "{", headers: { "content-type": "application/json" } },
        ],
      ]
      for (const [path, status, init] of cases) {
        const res = await send(path, { redirect: "manual", ...init })
        expect(res.status, path).toBe(status)
        expect(res.headers.get("x-seen"), path).toBe(init?.method ?? "GET")
      }
      quiet.mockRestore()
    },
  )

  both(
    "covers responses from preRoute, and a failing hook doesn't lose the response",
    () =>
      new Hyper()
        .use({
          name: "gate",
          request: {
            preRoute: ({ req }) =>
              req.url.endsWith("/gate") ? new Response("gate", { status: 403 }) : undefined,
            onResponse: async () => {
              throw new Error("hook broke")
            },
          },
        })
        .use(stamp)
        .get("/gate", () => ok({})) as unknown as Hyper,
    async (send) => {
      const logged = spyOn(console, "error").mockImplementation(() => {})
      const res = await send("/gate")
      expect(res.status).toBe(403)
      expect(res.headers.get("x-seen")).toBe("GET")
      expect(logged).toHaveBeenCalled()
      logged.mockRestore()
    },
  )

  test("covers app.invoke()", async () => {
    let seen = 0
    const a = new Hyper()
      .use({
        name: "count",
        request: {
          onResponse: () => {
            seen++
          },
        },
      })
      .get("/", () => ok({}))
      .build()
    await invoke(a, { method: "GET", path: "/" })
    expect(seen).toBe(1)
  })
})

describe("cookies()", () => {
  test("works destructured, and both forms share one jar", async () => {
    const a = new Hyper().get("/", (c) => {
      const { cookies } = c
      cookies().set("b", "2")
      return ok({ a: cookies().get("a"), b: c.cookies().get("b") })
    })
    const res = await a.fetch(new Request("http://local/", { headers: { cookie: "a=1" } }))
    expect(await res.json()).toEqual({ a: "1", b: "2" })
  })
})

describe("acceptsEncoding", () => {
  test.each([
    ["gzip, br", "br", true],
    ["gzip", "br", false],
    ["gzip;q=0, br", "gzip", false],
    ["gzip;q=0.0", "gzip", false],
    ["gzip; q=0.001", "gzip", true],
    ["GZIP;Q=1", "gzip", true],
    ["*", "zstd", true],
    ["*;q=0", "gzip", false],
    ["*;q=0, gzip", "gzip", true],
    ["gzip;q=0, *", "gzip", false],
    ["x-gzip", "gzip", false],
    ["gzip;q=junk", "gzip", false],
    ["", "gzip", false],
  ])("%p allows %p: %p", (header, encoding, expected) => {
    expect(acceptsEncoding(header, encoding)).toBe(expected)
  })
})

describe("server options", () => {
  test("http2 and http3 reach Bun.serve from either place", async () => {
    const seen: Record<string, unknown>[] = []
    const serve = spyOn(Bun, "serve").mockImplementation(((o: Record<string, unknown>) => {
      seen.push(o)
      return { port: 1, stop: () => {} }
    }) as never)
    const quiet = spyOn(console, "log").mockImplementation(() => {})
    try {
      await new Hyper({ http3: true }).get("/", "x").listen(0)
      await new Hyper().get("/", "x").listen({ port: 0, http2: true, http3: true })
      await new Hyper().get("/", "x").listen(0)
    } finally {
      serve.mockRestore()
      quiet.mockRestore()
    }
    expect(seen.map((o) => [o.http2, o.http3])).toEqual([
      [undefined, true],
      [true, true],
      [undefined, undefined],
    ])
  })
})
