import { afterAll, describe, expect, spyOn, test } from "bun:test"
import { Hyper, HyperError, ok } from "@hyper/core"
import { cors } from "../index.ts"

const ORIGIN = "https://app.example.com"
const app = new Hyper()
  .use(cors({ origin: [ORIGIN], credentials: true, exposeHeaders: ["x-total"] }))
  .get("/ok", () => ok({}))
  .get("/text", "hello")
  .get("/denied", () => {
    throw new HyperError({ status: 401, message: "sign in" })
  })
  .get("/crash", () => {
    throw new Error("boom")
  })
  .post("/json", () => ok({}))
  .build()
const server = Bun.serve({ port: 0, routes: app.routes as never, fetch: app.fetch })
afterAll(() => server.stop(true))

const JSON_POST = { method: "POST", body: "{", headers: { "content-type": "application/json" } }
const cases: [string, number, RequestInit?][] = [
  ["/ok", 200],
  ["/text", 200],
  ["/denied", 401],
  ["/crash", 500],
  ["/missing", 404],
  ["/ok", 405, { method: "DELETE" }],
  ["/json", 400, JSON_POST],
]

describe.each(["in-process", "live server"])("CORS headers, %s", (where) => {
  const send = async (path: string, origin: string | null, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    if (origin) headers.set("origin", origin)
    const full = { ...init, headers }
    return where === "in-process"
      ? app.fetch(new Request(`http://local${path}`, full))
      : fetch(`http://localhost:${server.port}${path}`, full)
  }

  test("are on every response, errors included", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => {})
    for (const [path, status, init] of cases) {
      const res = await send(path, ORIGIN, init)
      expect(res.status, path).toBe(status)
      expect(res.headers.get("access-control-allow-origin"), path).toBe(ORIGIN)
      expect(res.headers.get("access-control-allow-credentials"), path).toBe("true")
      expect(res.headers.get("access-control-expose-headers"), path).toBe("x-total")
      expect(res.headers.get("vary"), path).toBe("Origin")
    }
    quiet.mockRestore()
  })

  test("are never given to other origins, errors included", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => {})
    for (const origin of ["https://evil.example", `${ORIGIN}.evil.com`, "null", null]) {
      for (const [path, , init] of cases) {
        const res = await send(path, origin, init)
        expect(res.headers.get("access-control-allow-origin"), path).toBeNull()
        expect(res.headers.get("vary"), path).toBe("Origin")
      }
    }
    quiet.mockRestore()
  })

  test("a preflight is answered once, for unknown paths too", async () => {
    for (const path of ["/ok", "/missing"]) {
      const res = await send(path, ORIGIN, {
        method: "OPTIONS",
        headers: { "access-control-request-method": "DELETE" },
      })
      expect(res.status).toBe(204)
      expect(res.headers.get("access-control-allow-methods")).toContain("DELETE")
      expect(res.headers.get("vary")).toBe("Origin, Access-Control-Request-Headers")
    }
  })
})
