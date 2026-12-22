import { describe, expect, test } from "bun:test"
import { app, route } from "@hyper/core"
import { csp } from "../index.ts"

describe("@hyper/csp", () => {
  test("emits strict default-src 'none' CSP for JSON APIs", async () => {
    const a = app({
      routes: [route.get("/").handle(() => ({ ok: true }))],
      plugins: [csp()],
    })
    const res = await a.fetch(new Request("http://local/"))
    const header = res.headers.get("content-security-policy")!
    expect(header).toContain("default-src 'none'")
    expect(header).toContain("frame-ancestors 'none'")
    expect(header).toContain("form-action 'none'")
    expect(header).toContain("object-src 'none'")
    expect(header).toContain("upgrade-insecure-requests")
  })

  test("reportOnly flag switches header name", async () => {
    const a = app({
      routes: [route.get("/").handle(() => ({ ok: true }))],
      plugins: [csp({ reportOnly: true })],
    })
    const res = await a.fetch(new Request("http://local/"))
    expect(res.headers.get("content-security-policy")).toBeNull()
    expect(res.headers.get("content-security-policy-report-only")).toContain("default-src")
  })

  test("nonce: adds 'nonce-…' to script-src per response", async () => {
    const a = app({
      routes: [route.get("/").handle(({ ctx }) => ({ nonce: ctx.cspNonce }))],
      plugins: [csp({ nonce: true, directives: { "script-src": ["'self'"] } })],
    })
    const r1 = await a.fetch(new Request("http://local/"))
    const r2 = await a.fetch(new Request("http://local/"))
    const n1 = (await r1.json()) as { nonce: string }
    const n2 = (await r2.json()) as { nonce: string }
    expect(n1.nonce).toBeTruthy()
    expect(n2.nonce).toBeTruthy()
    expect(n1.nonce).not.toBe(n2.nonce)
    expect(r1.headers.get("content-security-policy")).toContain(`'nonce-${n1.nonce}'`)
  })

  test("reportUri adds report-uri + Report-To", async () => {
    const a = app({
      routes: [route.get("/").handle(() => "ok")],
      plugins: [csp({ reportUri: "https://reports.example.com/csp" })],
    })
    const res = await a.fetch(new Request("http://local/"))
    expect(res.headers.get("content-security-policy")).toContain(
      "report-uri https://reports.example.com/csp",
    )
    expect(res.headers.get("report-to")).toContain('"group":"csp"')
  })
})
