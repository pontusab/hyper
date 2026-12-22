import { describe, expect, test } from "bun:test"
import { Hyper, HyperError, html } from "@hyper/core"
import { csp } from "../index.ts"

const CSP = "content-security-policy"
const get = (app: Hyper, path = "/") => app.fetch(new Request(`http://local${path}`))

describe("csp()", () => {
  const routes = (app: Hyper) =>
    app
      .get("/", ({ ctx }) => html(`<script nonce="${ctx.cspNonce}"></script>`))
      .get("/fail", () => {
        throw new HyperError({ status: 400, message: "no" })
      }) as unknown as Hyper

  test("covers errors and unknown paths too", async () => {
    const app = routes(new Hyper().use(csp()) as unknown as Hyper)
    for (const [path, status] of [
      ["/", 200],
      ["/fail", 400],
      ["/missing", 404],
    ] as const) {
      const res = await get(app, path)
      expect(res.status).toBe(status)
      expect(res.headers.get(CSP), path).toContain("default-src 'none'")
    }
  })

  test("each request's header carries its own nonce, also when they overlap", async () => {
    const app = routes(new Hyper().use(csp({ nonce: true })) as unknown as Hyper)
    const all = await Promise.all(Array.from({ length: 10 }, () => get(app)))
    const nonces = new Set<string>()
    for (const res of all) {
      const nonce = /nonce="([^"]+)"/.exec(await res.text())![1]!
      nonces.add(nonce)
      expect(res.headers.get(CSP)).toContain(`script-src 'nonce-${nonce}'`)
      expect(res.headers.get(CSP)).toContain(`style-src 'nonce-${nonce}'`)
    }
    expect(nonces.size).toBe(10)
  })

  test("directives replace the default for that name only", async () => {
    const app = routes(
      new Hyper().use(csp({ directives: { "default-src": ["'self'"] } })) as unknown as Hyper,
    )
    const header = (await get(app)).headers.get(CSP)!
    expect(header).toContain("default-src 'self'")
    expect(header).not.toContain("default-src 'none'")
    expect(header).toContain("object-src 'none'")
  })

  test("sets the sibling headers", async () => {
    const app = routes(
      new Hyper().use(
        csp({
          headers: {
            referrerPolicy: "no-referrer",
            permissionsPolicy: "camera=()",
            crossOriginOpenerPolicy: "same-origin",
            crossOriginEmbedderPolicy: "require-corp",
            crossOriginResourcePolicy: "same-origin",
          },
        }),
      ) as unknown as Hyper,
    )
    const { headers } = await get(app, "/fail")
    expect(headers.get("referrer-policy")).toBe("no-referrer")
    expect(headers.get("permissions-policy")).toBe("camera=()")
    expect(headers.get("cross-origin-opener-policy")).toBe("same-origin")
    expect(headers.get("cross-origin-embedder-policy")).toBe("require-corp")
    expect(headers.get("cross-origin-resource-policy")).toBe("same-origin")
  })
})
