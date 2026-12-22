import { describe, expect, test } from "bun:test"
import { Hyper, ok, setClientIp } from "@hyper/core"
import { proxy } from "../index.ts"

describe("@hyper/proxy", () => {
  test("forwards prefix-matched requests with path stripping, hop-by-hop removal, and X-Forwarded headers", async () => {
    let seenUrl = ""
    let seenMethod = ""
    let seenHeaders: Headers | null = null
    let seenBody = ""

    const mockFetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      seenUrl = input.toString()
      seenMethod = init?.method ?? "GET"
      seenHeaders = new Headers(init?.headers)
      if (init?.body) {
        seenBody = await new Response(init.body as BodyInit).text()
      }
      return new Response(JSON.stringify({ upstream: true }), {
        status: 201,
        headers: {
          "content-type": "application/json",
          connection: "keep-alive, x-drop-me",
          "x-drop-me": "gone",
          "x-upstream": "yes",
        },
      })
    }

    const app = new Hyper()
      .use(
        proxy({
          prefix: "/api/billing",
          target: "https://billing.internal:8443",
          stripPrefix: true,
          headers: { "x-gateway": "hyper" },
          fetcher: mockFetcher,
        }),
      )
      .get("/local", () => ok({ local: true }))

    const incoming = new Request("http://edge.example.com/api/billing/invoices?limit=10", {
      method: "POST",
      body: '{"amount":42}',
      headers: {
        "content-type": "application/json",
        connection: "keep-alive",
        "x-forwarded-for": "10.0.0.1",
        "x-forwarded-host": "admin.internal",
        "x-real-ip": "10.0.0.1",
      },
    })
    setClientIp(incoming, "203.0.113.5")
    const res = await app.fetch(incoming)

    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ upstream: true })
    expect(seenUrl).toBe("https://billing.internal:8443/invoices?limit=10")
    expect(seenMethod).toBe("POST")
    expect(seenBody).toBe('{"amount":42}')
    expect(seenHeaders!.get("x-gateway")).toBe("hyper")
    expect(seenHeaders!.get("x-forwarded-host")).toBe("edge.example.com")
    expect(seenHeaders!.get("x-forwarded-proto")).toBe("http")
    expect(seenHeaders!.get("x-forwarded-for")).toBe("203.0.113.5")
    expect(seenHeaders!.get("x-real-ip")).not.toBe("10.0.0.1")
    expect(seenHeaders!.get("connection")).toBeNull()
    expect(res.headers.get("x-drop-me")).toBeNull()
    expect(res.headers.get("x-upstream")).toBe("yes")

    // Non-matching paths continue to local routes
    const local = await app.fetch(new Request("http://edge.example.com/local"))
    expect(await local.json()).toEqual({ local: true })
  })

  test("returns 502 on upstream network error and rejects non-http targets at boot", async () => {
    expect(() => proxy({ target: "file:///etc/passwd" })).toThrow(/unsupported protocol/)

    const forward = proxy({
      target: "https://upstream.local",
      fetcher: async () => {
        throw new Error("ECONNREFUSED")
      },
    })
    const res = await forward(new Request("http://local/test"))
    expect(res.status).toBe(502)
  })
})
