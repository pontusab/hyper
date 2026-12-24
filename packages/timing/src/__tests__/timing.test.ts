import { describe, expect, test } from "bun:test"
import { Hyper, middlewareTag, ok } from "@hyper/core"
import { timing, timingPlugin } from "../index.ts"

describe("@hyper/timing", () => {
  test("plugin records total + custom spans and sets Server-Timing header", async () => {
    const app = new Hyper()
      .use(timingPlugin({ crossOrigin: true }))
      .get("/items", async ({ ctx }) => {
        ctx.timing?.start("auth", "Token check")
        ctx.timing?.end("auth")
        const val = await ctx.timing?.measure("db", async () => {
          await Bun.sleep(2)
          return 42
        })
        ctx.timing?.set("cache", 0.5, "L1 hit")
        return ok({ val })
      })

    const res = await app.fetch(new Request("http://local/items"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ val: 42 })
    const st = res.headers.get("server-timing") ?? ""
    expect(st).toContain("auth;dur=")
    expect(st).toContain('desc="Token check"')
    expect(st).toContain("db;dur=")
    expect(st).toContain('cache;dur=0.50;desc="L1 hit"')
    expect(st).toContain("total;dur=")
    expect(res.headers.get("timing-allow-origin")).toBe("*")
  })

  test("middleware supports sync handlers and respects enabled predicate", async () => {
    const app = new Hyper()
      .use(timing({ enabled: (req) => req.headers.get("x-debug") === "1" }))
      .get("/fast", ({ ctx }) => {
        const res = ctx.timing?.measure("compute", () => 1 + 1) ?? 2
        return ok({ res })
      })

    const off = await app.fetch(new Request("http://local/fast"))
    expect(off.headers.get("server-timing")).toBeNull()

    const on = await app.fetch(new Request("http://local/fast", { headers: { "x-debug": "1" } }))
    const st = on.headers.get("server-timing") ?? ""
    expect(st).toContain("compute;dur=")
    expect(st).toContain("total;dur=")
  })

  test("measure still records span when function throws", async () => {
    let header = ""
    const app = new Hyper().use(timingPlugin()).get("/err", ({ ctx }) => {
      try {
        ctx.timing?.measure("boom", () => {
          throw new Error("fail")
        })
      } catch {
        header = ctx.timing?.toHeader() ?? ""
      }
      return ok({ handled: true })
    })

    const res = await app.fetch(new Request("http://local/err"))
    expect(res.status).toBe(200)
    expect(header).toContain("boom;dur=")
  })

  test("handles immutable response headers and tags middleware", async () => {
    const app = new Hyper()
      .use(timing({ crossOrigin: true }))
      .get("/redir", () => Response.redirect("https://example.com/", 302))
    const res = await app.fetch(new Request("http://local/redir"))
    expect(res.status).toBe(302)
    expect(res.headers.get("server-timing")).toContain("total;dur=")
    expect(res.headers.get("timing-allow-origin")).toBe("*")
    expect(middlewareTag(timing())).toBe("@hyper/timing")
    expect(middlewareTag(timing({ enabled: false }))).toBe("@hyper/timing")
  })
})
