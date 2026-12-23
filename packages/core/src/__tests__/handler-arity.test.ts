import { describe, expect, test } from "bun:test"
import { serve } from "../adapters/bun.ts"
import { Hyper, MINIMAL_SECURITY, type Middleware, clientIp, route } from "../index.ts"

const wrap =
  <T extends (...args: never[]) => unknown>(fn: T) =>
  (...args: Parameters<T>): ReturnType<T> =>
    fn(...args) as ReturnType<T>

function buildApp(minimal: boolean) {
  const mwPassValue = (label: string): Middleware => {
    return ({ next }) => next(`mapped-${label}`)
  }

  let app = new Hyper()
  if (minimal) app = app.security(MINIMAL_SECURITY)

  return app
    .use(
      route
        .get("/wrapped")
        .handle(wrap((c) => ({ path: new URL(c.req.url).pathname, ip: clientIp(c.req) !== null }))),
    )
    .use(
      route.get("/default").handle((c = {} as never) => ({
        hasReq: typeof c === "object" && c !== null && "req" in c,
        path: (c as { req?: Request }).req
          ? new URL((c as { req: Request }).req.url).pathname
          : null,
      })),
    )
    .use(
      route
        .get("/zero-length")
        .handle(
          Object.defineProperty(
            (c: { req: Request }) => ({ path: new URL(c.req.url).pathname }),
            "length",
            { value: 0 },
          ),
        ),
    )
    .use(
      route
        .get("/mw-1")
        .use(mwPassValue("1"))
        .handle(wrap((c) => ({ path: new URL(c.req.url).pathname }))),
    )
    .use(
      route
        .get("/mw-2")
        .use(mwPassValue("1"))
        .use(mwPassValue("2"))
        .handle(wrap((c) => ({ path: new URL(c.req.url).pathname }))),
    )
    .use(
      route
        .get("/mw-3")
        .use(mwPassValue("1"))
        .use(mwPassValue("2"))
        .use(mwPassValue("3"))
        .handle((c = {} as never) => ({
          path: (c as { req?: Request }).req
            ? new URL((c as { req: Request }).req.url).pathname
            : null,
        })),
    )
}

describe("handlers with rest, default, or zero formal parameters (#49)", () => {
  for (const [label, minimal] of [
    ["default security", false],
    ["MINIMAL_SECURITY", true],
  ] as const) {
    test(`${label}: receives context under app.fetch()`, async () => {
      const app = buildApp(minimal).build()

      expect(await (await app.fetch(new Request("http://local/wrapped"))).json()).toEqual({
        path: "/wrapped",
        ip: false,
      })
      expect(await (await app.fetch(new Request("http://local/default"))).json()).toEqual({
        hasReq: true,
        path: "/default",
      })
      expect(await (await app.fetch(new Request("http://local/zero-length"))).json()).toEqual({
        path: "/zero-length",
      })
      expect(await (await app.fetch(new Request("http://local/mw-1"))).json()).toEqual({
        path: "/mw-1",
      })
      expect(await (await app.fetch(new Request("http://local/mw-2"))).json()).toEqual({
        path: "/mw-2",
      })
      expect(await (await app.fetch(new Request("http://local/mw-3"))).json()).toEqual({
        path: "/mw-3",
      })
    })

    test(`${label}: receives context and clientIp() under .listen()`, async () => {
      const server = serve(buildApp(minimal).build(), { port: 0 })
      try {
        const base = `http://127.0.0.1:${server.port}`

        expect(await (await fetch(`${base}/wrapped`)).json()).toEqual({
          path: "/wrapped",
          ip: true,
        })
        expect(await (await fetch(`${base}/default`)).json()).toEqual({
          hasReq: true,
          path: "/default",
        })
        expect(await (await fetch(`${base}/zero-length`)).json()).toEqual({
          path: "/zero-length",
        })
        expect(await (await fetch(`${base}/mw-1`)).json()).toEqual({ path: "/mw-1" })
        expect(await (await fetch(`${base}/mw-2`)).json()).toEqual({ path: "/mw-2" })
        expect(await (await fetch(`${base}/mw-3`)).json()).toEqual({ path: "/mw-3" })
      } finally {
        await server.stop(true)
      }
    })
  }

  test("receives context with lifecycle hooks and .derive() (dispatchFullAsync)", async () => {
    const app = new Hyper()
      .derive(() => ({ role: "admin" }))
      .use(
        route.get("/derived-wrapped").handle(
          wrap((c) => ({
            path: new URL(c.req.url).pathname,
            role: (c.ctx as { role?: string }).role,
          })),
        ),
      )
      .build()

    expect(await (await app.fetch(new Request("http://local/derived-wrapped"))).json()).toEqual({
      path: "/derived-wrapped",
      role: "admin",
    })
  })
})
