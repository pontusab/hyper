import { describe, expect, test } from "bun:test"
import { Hyper, HyperError } from "@hyper/core"
import { type TimingConfig, timing, timingPlugin } from "../index.ts"

const kinds = [
  ["plugin", timingPlugin],
  ["middleware", timing],
] as const

describe.each(kinds)("Server-Timing from the %s", (_kind, make) => {
  const header = async (config: TimingConfig, record: (t: any) => unknown) => {
    const app = new Hyper().use(make(config) as never).get("/", async ({ ctx }) => {
      await record(ctx.timing)
      return {}
    })
    const res = await app.fetch(new Request("http://local/"))
    expect(res.status).toBe(200)
    return res.headers.get("server-timing")
  }

  test("text that isn't safe in a header can't fail the request or add metrics", async () => {
    expect(
      await header({ total: false }, (t) => {
        t.set("db, evil;dur=9", 1, 'say "hi" \\ é\r\nx: y')
        t.set("日本", 2)
      }),
    ).toBe('dbevildur9;dur=1.00;desc="say \\"hi\\" \\\\ ???x: y", metric;dur=2.00')
  })

  test("total and precision are configurable", async () => {
    expect(await header({ total: false }, () => {})).toBeNull()
    expect(
      await header({ totalName: "all", totalDescription: "", precision: 0 }, () => {}),
    ).toMatch(/^all;dur=\d+$/)
  })

  test("measure() returns the value, rethrows, and records both", async () => {
    const value = await header({ total: false, precision: 0 }, async (t) => {
      expect(t.measure("a", () => 1)).toBe(1)
      expect(await t.measure("b", async () => 2)).toBe(2)
      await expect(t.measure("c", () => Promise.reject(new Error("x")))).rejects.toThrow("x")
      expect(t.end("never-started")).toBe(0)
    })
    expect(value!.split(", ").map((m) => m.split(";")[0])).toEqual(["a", "b", "c"])
  })

  test("enabled: false adds nothing", async () => {
    expect(await header({ enabled: false }, (t) => expect(t).toBeUndefined())).toBeNull()
  })
})

test("the plugin also times requests that fail", async () => {
  const app = new Hyper().use(timingPlugin()).get("/", ({ ctx }) => {
    ctx.timing!.set("db", 1)
    throw new HyperError({ status: 409, message: "no" })
  })
  const res = await app.fetch(new Request("http://local/"))
  expect(res.status).toBe(409)
  expect(res.headers.get("server-timing")).toStartWith("db;dur=1.00, total;dur=")
})
