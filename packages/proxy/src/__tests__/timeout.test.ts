import { afterAll, describe, expect, test } from "bun:test"
import { proxy } from "../index.ts"

const upstream = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === "/stuck") {
      await Bun.sleep(1_000)
      return new Response("late")
    }
    return new Response(
      (async function* () {
        for (let i = 1; i <= 6; i++) {
          yield `${i} `
          await Bun.sleep(50)
        }
      })() as never,
    )
  },
})
afterAll(() => upstream.stop(true))

describe("timeoutMs", () => {
  const forward = proxy({ target: upstream.url.origin, timeoutMs: 120 })

  test("doesn't cut off a download that has started", async () => {
    const res = await forward(new Request("http://x/slow"))
    expect(await res.text()).toBe("1 2 3 4 5 6 ")
  })

  test("answers 504 when the upstream doesn't respond", async () => {
    const start = performance.now()
    const res = await forward(new Request("http://x/stuck"))
    expect(res.status).toBe(504)
    expect(performance.now() - start).toBeLessThan(900)
  })

  test("a client that leaves still ends the upstream request", async () => {
    const client = new AbortController()
    const res = await forward(new Request("http://x/slow", { signal: client.signal }))
    const reader = res.body!.getReader()
    await reader.read()
    client.abort()
    const rest = async () => {
      while (!(await reader.read()).done);
    }
    await expect(rest()).rejects.toThrow()
  })

  test("an unreachable upstream is a 502", async () => {
    const res = await proxy({ target: "http://127.0.0.1:1", timeoutMs: 500 })(
      new Request("http://x/"),
    )
    expect(res.status).toBe(502)
  })
})
