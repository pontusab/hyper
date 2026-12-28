import { describe, expect, test } from "bun:test"
import { app, route } from "@hyper/core"
import { cors } from "../index.ts"

describe("@hyper/cors", () => {
  const r = route.get("/").handle(() => "ok")
  const a = app({
    routes: [r],
    plugins: [cors({ origin: ["https://example.com"], credentials: true })],
  })

  test("responds to preflight with allowed origin", async () => {
    const res = await a.fetch(
      new Request("http://local/", {
        method: "OPTIONS",
        headers: {
          origin: "https://example.com",
          "access-control-request-method": "GET",
        },
      }),
    )
    expect(res.status).toBe(204)
    expect(res.headers.get("access-control-allow-origin")).toBe("https://example.com")
    expect(res.headers.get("access-control-allow-credentials")).toBe("true")
  })

  test("rejects disallowed origin silently (no ACAO header)", async () => {
    const res = await a.fetch(
      new Request("http://local/", {
        method: "OPTIONS",
        headers: {
          origin: "https://evil.com",
          "access-control-request-method": "GET",
        },
      }),
    )
    expect(res.status).toBe(204)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
  })

  test("throws on wildcard+credentials combo (even with allowAnyOrigin)", () => {
    expect(() => cors({ origin: "*", credentials: true, allowAnyOrigin: true })).toThrow(
      /credentials/,
    )
  })

  test("throws on bare wildcard origin without allowAnyOrigin opt-in", () => {
    expect(() => cors({ origin: "*" })).toThrow(/refused by default/)
  })

  test("allowAnyOrigin: true permits wildcard explicitly (opt-in footgun)", () => {
    expect(() => cors({ origin: "*", allowAnyOrigin: true })).not.toThrow()
  })

  test("simple GET gets ACAO header when origin allowed", async () => {
    const res = await a.fetch(
      new Request("http://local/", { headers: { origin: "https://example.com" } }),
    )
    expect(res.headers.get("access-control-allow-origin")).toBe("https://example.com")
  })

  test("automatically exposes x-hyper-sse-encoding on sseJson() responses for cross-origin browsers", async () => {
    const sseApp = app({
      plugins: [cors({ origin: ["https://example.com"], exposeHeaders: ["x-request-id"] })],
      routes: [
        route.get("/events").handle(
          () =>
            new Response("data: {}\n\n", {
              headers: {
                "content-type": "text/event-stream",
                "x-hyper-sse-encoding": "json",
              },
            }),
        ),
      ],
    })
    const res = await sseApp.fetch(
      new Request("http://local/events", { headers: { origin: "https://example.com" } }),
    )
    expect(res.headers.get("access-control-expose-headers")).toBe(
      "x-request-id, x-hyper-sse-encoding",
    )
  })
})
