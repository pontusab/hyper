import { describe, expect, test } from "bun:test"
import type { Result } from "@hyper/client"
import { Hyper, ok } from "@hyper/core"
import { Suspense, createElement, use } from "react"
import { createIsomorphicClient, unwrapResult } from "../index.ts"
import {
  hydrationScript,
  renderHtml,
  renderMarkup,
  renderStream,
  serializeState,
} from "../server.ts"

function makeTestApp() {
  return new Hyper({ security: { headers: true } })
    .get("/health", () => ok({ ok: true as const }))
    .get("/users/:id", ({ params }) => ok({ id: params.id, name: `User ${params.id}` }))
}

type TestApp = ReturnType<typeof makeTestApp>

describe("unwrapResult", () => {
  test("returns data on ok and throws typed error on !ok", async () => {
    const good: Result<{ id: string }, { code: "BAD" }> = {
      ok: true,
      status: 200,
      data: { id: "1" },
    }
    expect(await unwrapResult(Promise.resolve(good))).toEqual({ id: "1" })

    const bad: Result<{ id: string }, { code: "BAD" }> = {
      ok: false,
      status: 400,
      error: { code: "BAD" },
    }
    await expect(unwrapResult(Promise.resolve(bad))).rejects.toEqual({ code: "BAD" })
  })
})

describe("createIsomorphicClient", () => {
  test("dispatches in-process to app.fetch on the server with zero HTTP round-trip", async () => {
    const app = makeTestApp()
    let networkCalled = false
    const client = createIsomorphicClient<TestApp>({
      app,
      fetch: () => {
        networkCalled = true
        return Promise.resolve(new Response("unexpected", { status: 500 }))
      },
    })

    const res = await client.users({ id: "u1" }).get()
    expect(res).toEqual({ id: "u1", name: "User u1" })
    expect(networkCalled).toBe(false)
  })

  test("falls back to custom fetch + baseUrl when app is not provided", async () => {
    const app = makeTestApp()
    let fetchedUrl = ""
    const client = createIsomorphicClient<TestApp>({
      baseUrl: "https://api.example.com",
      fetch: (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init)
        fetchedUrl = req.url
        return Promise.resolve(app.fetch(req))
      },
    })

    const res = await client.health.get()
    expect(res).toEqual({ ok: true })
    expect(fetchedUrl).toBe("https://api.example.com/health")
  })
})

describe("@hyper/react/server — SSR, React Email & XSS-safe hydration", () => {
  test("renderStream streams React 19 Suspense boundaries and preserves Hyper security headers", async () => {
    const deferred = Promise.resolve("Streamed Content")
    function AsyncPanel() {
      const text = use(deferred)
      return createElement("p", null, text)
    }

    const ssrApp = new Hyper({ security: { headers: true } }).get("/ssr", ({ req }) =>
      renderStream(
        createElement(
          "html",
          null,
          createElement(
            "body",
            null,
            createElement(
              Suspense,
              { fallback: createElement("span", null, "Loading...") },
              createElement(AsyncPanel),
            ),
          ),
        ),
        { signal: req.signal },
      ),
    )

    const res = await ssrApp.fetch(new Request("http://hyper.local/ssr"))
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    const html = await res.text()
    expect(html).toContain("Streamed Content")
  })

  test("renderStream redacts internal shell errors and never leaks stack traces to clients", async () => {
    function Broken() {
      throw new Error("SECRET_DB_PASSWORD=hunter2")
    }

    let logged: unknown
    const res = await renderStream(createElement(Broken), {
      onError: (err) => {
        logged = err
      },
    })

    expect(res.status).toBe(500)
    const body = await res.text()
    expect(body).not.toContain("hunter2")
    expect(body).not.toContain("SECRET_DB_PASSWORD")
    expect(logged).toBeInstanceOf(Error)
  })

  test("renderHtml and renderMarkup render static pages and React Email strings", async () => {
    const res = renderHtml(createElement("html", null, createElement("body", null, "Hello")), {
      status: 201,
      headers: { "x-custom": "1", server: "leaked-server" },
    })
    expect(res.status).toBe(201)
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(res.headers.get("x-custom")).toBe("1")
    expect(res.headers.get("server")).toBeNull()
    expect(await res.text()).toBe("<!doctype html><html><head></head><body>Hello</body></html>")

    const email = renderMarkup(createElement("table", null, createElement("tbody", null, "Hi")))
    expect(email).toBe("<table><tbody>Hi</tbody></table>")

    await expect(
      renderStream(createElement("div", null, "x"), { nonce: 'bad" onload="x' }),
    ).rejects.toThrow(/nonce/)
  })

  test("serializeState and hydrationScript neutralize XSS breakout vectors and reject unsafe IDs/nonces", () => {
    const payload = {
      xss: "</script><script>alert(1)</script>",
      amp: "a & b > c",
      sep: "line\u2028break\u2029here",
    }
    const serialized = serializeState(payload)
    expect(serialized).not.toContain("</script>")
    expect(serialized).not.toContain("<")
    expect(serialized).not.toContain(">")
    expect(serialized).not.toContain("&")
    expect(serialized).not.toContain("\u2028")
    expect(serialized).not.toContain("\u2029")
    expect(JSON.parse(serialized)).toEqual(payload)

    const tag = hydrationScript("__HYPER_STATE__", payload, "abc123+/=")
    expect(tag).toContain('<script id="__HYPER_STATE__" type="application/json" nonce="abc123+/=">')
    expect(tag.endsWith("</script>")).toBe(true)

    expect(() => hydrationScript('bad" onclick="x', {})).toThrow()
    expect(() => hydrationScript("__HYPER_STATE__", {}, 'bad" onload="x')).toThrow()
  })
})
