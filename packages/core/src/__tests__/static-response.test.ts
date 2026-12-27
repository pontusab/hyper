import { describe, expect, test } from "bun:test"
import { app, route } from "../index.ts"

describe("route.staticResponse() + Bun.serve native static routes", () => {
  test("serves a static Response unchanged through fetch()", async () => {
    const r = route.get("/health").staticResponse(Response.json({ ok: true }, { status: 200 }))
    const a = app({ routes: [r] })
    const res = await a.fetch(new Request("http://local/health"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  test("routes map mounts the static Response itself (not a fn)", () => {
    const r = route.get("/robots.txt").staticResponse(
      new Response("User-agent: *\nDisallow:\n", {
        headers: { "content-type": "text/plain" },
      }),
    )
    const a = app({ routes: [r] })
    expect(a.routes["/robots.txt"]).toHaveProperty("GET", expect.any(Response))
  })

  test("tags kind='static' on the route list", () => {
    const r = route.get("/x").staticResponse(new Response("ok"))
    const a = app({ routes: [r] })
    const only = a.routeList[0]!
    expect(only.kind).toBe("static")
    expect(only.staticResponse).toBeInstanceOf(Response)
  })

  test("native static routes carry default security headers and route overrides", async () => {
    const page = new Response("<h1>Hi</h1>", { headers: { "content-type": "text/html" } })
    const r = route
      .get("/")
      .meta({ headers: { "cache-control": "max-age=60" } })
      .staticResponse(page)
    const a = app({ routes: [r], security: { headers: true } })
    const mounted = (a.routes["/"] as Record<string, Response>).GET!
    expect(mounted).toBeInstanceOf(Response)
    expect(mounted.headers.get("x-frame-options")).toBe("DENY")
    expect(mounted.headers.get("x-content-type-options")).toBe("nosniff")
    expect(mounted.headers.get("cache-control")).toBe("max-age=60")
    // Does not mutate the caller's Response object.
    expect(page.headers.get("x-frame-options")).toBeNull()

    // Live Bun.serve matches app.fetch().
    const server = Bun.serve({ port: 0, routes: a.routes, fetch: a.fetch })
    try {
      const viaListen = await fetch(`http://localhost:${server.port}/`)
      expect(viaListen.headers.get("x-frame-options")).toBe("DENY")
      expect(viaListen.headers.get("x-content-type-options")).toBe("nosniff")
      expect(viaListen.headers.get("cache-control")).toBe("max-age=60")
    } finally {
      await server.stop(true)
    }

    // Opting out via security.headers: false leaves default headers off.
    const bare = app({
      routes: [route.get("/").staticResponse(new Response("<h1>Hi</h1>"))],
      security: { headers: false },
    })
    const bareMounted = (bare.routes["/"] as Record<string, Response>).GET!
    expect(bareMounted.headers.get("x-frame-options")).toBeNull()
  })
})
