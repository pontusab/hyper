/**
 * Unit and `.listen()` parity tests for `classifyHandler`, inlined query parsing,
 * memoized `c.defer`, and pure-input Bun native route fast paths.
 */

import { describe, expect, test } from "bun:test"
import { serve } from "../adapters/bun.ts"
import { parseQueryFromRawUrl } from "../http/url.ts"
import { DEFAULT_SECURITY, Hyper, HyperError, STRICT_SECURITY, app, route } from "../index.ts"
import {
  HANDLER_BODY,
  HANDLER_FULL,
  HANDLER_PARAMS,
  HANDLER_QUERY,
  HANDLER_REQ,
  HANDLER_ZERO_ARG,
  classifyHandler,
} from "../runtime/handler-shape.ts"
import type { RouteHandler } from "../types.ts"

const asHandler = (fn: unknown): RouteHandler => fn as RouteHandler

describe("classifyHandler", () => {
  test("classifies zero-arg and pure destructured arrow handlers", () => {
    expect(classifyHandler(asHandler(() => "ok"))).toBe(HANDLER_ZERO_ARG)
    expect(classifyHandler(asHandler(async () => "ok"))).toBe(HANDLER_ZERO_ARG)
    expect(classifyHandler(asHandler(({ params }: any) => params))).toBe(HANDLER_PARAMS)
    expect(classifyHandler(asHandler(({ query }: any) => query))).toBe(HANDLER_QUERY)
    expect(classifyHandler(asHandler(({ body }: any) => body))).toBe(HANDLER_BODY)
    expect(classifyHandler(asHandler(({ req }: any) => req))).toBe(HANDLER_REQ)
    expect(classifyHandler(asHandler(({ params, req }: any) => [params, req]))).toBe(
      HANDLER_PARAMS | HANDLER_REQ,
    )
    expect(classifyHandler(asHandler(({ params, query, req }: any) => [params, query, req]))).toBe(
      HANDLER_PARAMS | HANDLER_QUERY | HANDLER_REQ,
    )
    expect(classifyHandler(asHandler(({ params, query }: any) => [params, query]))).toBe(
      HANDLER_PARAMS | HANDLER_QUERY,
    )
    expect(classifyHandler(asHandler(async ({ params, body }: any) => [params, body]))).toBe(
      HANDLER_PARAMS | HANDLER_BODY,
    )
    // Renamed bindings (emitted by `bun compile --minify`) and trailing commas.
    expect(classifyHandler(asHandler(({ params: p, query: q }: any) => [p, q]))).toBe(
      HANDLER_PARAMS | HANDLER_QUERY,
    )
    expect(classifyHandler(asHandler(({ body: b }: any) => b))).toBe(HANDLER_BODY)
    // Trailing comma syntax via Function source shape.
    const trailing = new Function("return ({ params, query, }) => [params, query]")()
    expect(classifyHandler(asHandler(trailing))).toBe(HANDLER_PARAMS | HANDLER_QUERY)
    // `async(` without space (emitted by minifiers).
    const compactAsync = new Function("return async({body:b})=>b")()
    expect(classifyHandler(asHandler(compactAsync))).toBe(HANDLER_BODY)
  })

  test("falls back to HANDLER_FULL for anything outside pure flat destructuring", () => {
    // Full context identifier
    expect(classifyHandler(asHandler((c: any) => c.params))).toBe(HANDLER_FULL)
    // Non-pure context fields
    expect(classifyHandler(asHandler(({ params, ctx }: any) => [params, ctx]))).toBe(HANDLER_FULL)
    expect(classifyHandler(asHandler(({ params, defer }: any) => [params, defer]))).toBe(
      HANDLER_FULL,
    )
    expect(classifyHandler(asHandler(({ params, cookies }: any) => [params, cookies]))).toBe(
      HANDLER_FULL,
    )
    expect(
      classifyHandler(asHandler(({ params, responseHeaders }: any) => [params, responseHeaders])),
    ).toBe(HANDLER_FULL)
    expect(classifyHandler(asHandler(({ headers }: any) => headers))).toBe(HANDLER_FULL)
    expect(classifyHandler(asHandler(({ url }: any) => url))).toBe(HANDLER_FULL)
    // Regular functions (can read `arguments` / `this`) and bound functions
    expect(
      classifyHandler(
        asHandler(function () {
          return "ok"
        }),
      ),
    ).toBe(HANDLER_FULL)
    expect(classifyHandler(asHandler((() => "ok").bind(null)))).toBe(HANDLER_FULL)
    // Empty destructuring, defaults, rest patterns, nested destructuring, comments
    expect(classifyHandler(asHandler(({}: any) => "ok"))).toBe(HANDLER_FULL)
    expect(classifyHandler(asHandler(({ params = {} }: any) => params))).toBe(HANDLER_FULL)
    expect(classifyHandler(asHandler(({ params, ...rest }: any) => [params, rest]))).toBe(
      HANDLER_FULL,
    )
    expect(classifyHandler(asHandler(({ params: { id } }: any) => id))).toBe(HANDLER_FULL)
    const withComment = new Function("return ({ /* c */ params }) => params")()
    expect(classifyHandler(asHandler(withComment))).toBe(HANDLER_FULL)
  })
})

describe("parseQueryFromRawUrl edge cases", () => {
  test("parses single, repeated, valueless, encoded, fragment, and prototype keys safely", () => {
    expect(parseQueryFromRawUrl("http://local/u")).toEqual({})
    expect(parseQueryFromRawUrl("http://local/u?")).toEqual({})
    expect(parseQueryFromRawUrl("http://local/u?name=ada")).toEqual({ name: "ada" })
    expect(parseQueryFromRawUrl("http://local/u?a=1&b=2&a=3")).toEqual({
      a: ["1", "3"],
      b: "2",
    })
    expect(parseQueryFromRawUrl("http://local/u?flag&x=1#section")).toEqual({
      flag: "",
      x: "1",
    })
    expect(parseQueryFromRawUrl("http://local/u?q=hello+world&tag=a%20b#frag")).toEqual({
      q: "hello world",
      tag: "a b",
    })
    expect(parseQueryFromRawUrl("http://local/u?toString=safe&valueOf=ok")).toEqual({
      toString: "safe",
      valueOf: "ok",
    })
    // Forbidden prototype-chain keys are dropped in both ASCII and decoded paths.
    const asciiProto = parseQueryFromRawUrl(
      "http://local/u?__proto__=bad&constructor=bad&prototype=bad&ok=1",
    )
    expect(Object.keys(asciiProto)).toEqual(["ok"])
    expect(asciiProto.ok).toBe("1")
    const decodedProto = parseQueryFromRawUrl(
      "http://local/u?%5F%5Fproto%5F%5F=bad&constructor=bad&ok=hello+world",
    )
    expect(Object.keys(decodedProto)).toEqual(["ok"])
    expect(decodedProto.ok).toBe("hello world")
  })
})

describe("RequestContext.defer memoization", () => {
  test("returns a stable function reference across repeated reads and still enforces finalization", async () => {
    let sameRef = false
    let ran = 0
    let leakedDefer: ((fn: () => void) => void) | undefined
    const a = app({
      routes: [
        route.get("/defer").handle((c) => {
          const d1 = c.defer
          const d2 = c.defer
          sameRef = d1 === d2
          leakedDefer = d1
          d1(() => {
            ran += 1
          })
          d2(() => {
            ran += 10
          })
          return "ok"
        }),
      ],
    })
    const res = await a.fetch(new Request("http://local/defer"))
    expect(res.status).toBe(200)
    await a.dispose()
    expect(sameRef).toBe(true)
    expect(ran).toBe(11)
    expect(() => leakedDefer!(() => {})).toThrow("after response finalized")
  })
})

describe("pure-input Bun.serve native fast path parity", () => {
  test("matches app.fetch() on GET params/query, POST/PUT body, errors, security guards, and headers", async () => {
    const syncSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate(v: unknown) {
          if (typeof v === "object" && v !== null && typeof (v as any).name === "string") {
            return { value: v as { name: string } }
          }
          return { issues: [{ message: "name required" }] }
        },
      },
    }

    const h = new Hyper({ security: { ...DEFAULT_SECURITY, headers: true, maxJsonDepth: 4 } })
      .get("/params/:id", ({ params }) => ({ id: params.id }))
      .get("/query", ({ query }) => ({ q: (query as Record<string, string>).q }))
      .get("/both/:id", ({ params, query }) => ({
        id: params.id,
        name: (query as Record<string, string>).name,
      }))
      .get("/custom-res", ({ query }) => {
        return new Response((query as Record<string, string>).v ?? "x", {
          headers: { server: "leaky-server" },
        })
      })
      .get("/throw/:id", ({ params }) => {
        if (params.id === "hyper") {
          throw new HyperError({ status: 418, code: "teapot", message: "short and stout" })
        }
        throw new Error("internal-db-password")
      })
      .post("/items", ({ body }) => ({ ok: true, body }))
      .post("/validated", { body: syncSchema }, ({ body }) => ({ ok: true, name: body.name }))
      .put("/items/:id", ({ params, body }) => ({ id: params.id, body }))
      .post("/async-post", async ({ body }) => {
        await Promise.resolve()
        return { async: true, body }
      })

    const server = serve(h.build(), { port: 0 })
    try {
      const base = `http://127.0.0.1:${server.port}`
      const checkParity = async (path: string, init?: RequestInit) => {
        const [fRes, lRes] = await Promise.all([
          h.fetch(new Request(`http://local${path}`, init)),
          fetch(`${base}${path}`, init),
        ])
        expect(lRes.status).toBe(fRes.status)
        expect(await lRes.text()).toBe(await fRes.text())
        expect(lRes.headers.get("x-content-type-options")).toBe(
          fRes.headers.get("x-content-type-options"),
        )
        expect(lRes.headers.get("server")).toBeNull()
        return lRes
      }

      await checkParity("/params/42")
      await checkParity("/query?q=hello+world")
      await checkParity("/both/99?name=ada")
      await checkParity("/custom-res?v=hi")
      await checkParity("/throw/hyper")
      await checkParity("/throw/secret")

      const jsonHeaders = { "content-type": "application/json" }
      await checkParity("/items", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "ada" }),
      })
      await checkParity("/items", {
        method: "POST",
        headers: jsonHeaders,
        body: '{"__proto__":{"admin":true}}',
      })
      await checkParity("/items", {
        method: "POST",
        headers: jsonHeaders,
        body: '{"a":{"b":{"c":{"d":{"e":1}}}}}',
      })
      await checkParity("/items", {
        method: "POST",
        headers: jsonHeaders,
        body: "{broken",
      })
      await checkParity("/validated", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "ada" }),
      })
      await checkParity("/validated", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ wrong: 1 }),
      })
      await checkParity("/items/77", {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify({ role: "admin" }),
      })
      await checkParity("/async-post", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ x: 1 }),
      })
    } finally {
      await server.stop(true)
    }
  })

  test("preserves strict security behavior (headers off + server header stripping)", async () => {
    const h = new Hyper({ security: { ...STRICT_SECURITY, headers: false } })
      .get(
        "/bare/:id",
        ({ params }) => new Response(params.id, { headers: { server: "should-be-stripped" } }),
      )
      .get("/pure-req/:id", ({ params, query, req }) => ({
        id: params.id,
        tab: query.tab ?? null,
        method: req.method,
        hasSignal: req.signal instanceof AbortSignal,
        header: req.headers.get("x-test"),
      }))
      .get("/async-pure/:id", async ({ params, query, req }) => {
        if (params.id === "hyper-err") {
          throw new HyperError({ status: 422, code: "bad_item", message: "invalid item" })
        }
        if (params.id === "boom") {
          throw new Error("secret-async-password")
        }
        if (params.id === "res") {
          return new Response(`ok:${query.tab ?? "none"}:${req.method}`, {
            headers: { "content-type": "text/plain", server: "leaked" },
          })
        }
        return { id: params.id, tab: query.tab ?? null, method: req.method }
      })
    const built = h.build()
    const server = serve(built, { port: 0 })
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/bare/123`)
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("123")
      expect(res.headers.get("server")).toBeNull()

      const liveReq = await fetch(`http://127.0.0.1:${server.port}/pure-req/42?tab=overview`, {
        headers: { "x-test": "hello" },
      })
      const fetchReq = await built.fetch(
        new Request("http://127.0.0.1/pure-req/42?tab=overview", {
          headers: { "x-test": "hello" },
        }),
      )
      expect(await liveReq.json()).toEqual({
        id: "42",
        tab: "overview",
        method: "GET",
        hasSignal: true,
        header: "hello",
      })
      expect(await fetchReq.json()).toEqual({
        id: "42",
        tab: "overview",
        method: "GET",
        hasSignal: true,
        header: "hello",
      })

      // Async pure fast path parity: Response (+ server header stripping), JSON, HyperError, and redacted Error
      for (const path of [
        "/async-pure/res?tab=stream",
        "/async-pure/99?tab=json",
        "/async-pure/hyper-err",
        "/async-pure/boom",
      ]) {
        const live = await fetch(`http://127.0.0.1:${server.port}${path}`)
        const direct = await built.fetch(new Request(`http://127.0.0.1${path}`))
        expect(live.status).toBe(direct.status)
        expect(live.headers.get("server")).toBeNull()
        const liveText = await live.text()
        const directText = await direct.text()
        expect(liveText).toBe(directText)
        expect(liveText).not.toContain("secret-async-password")
      }
    } finally {
      await server.stop(true)
    }
  })
})
