import { expect, test } from "bun:test"
import { Hyper, sse } from "@hyper/core"
import { subscribe } from "../sse.ts"

test("keep-alive comments and retry don't show up as events", async () => {
  async function* source() {
    yield { data: "one\ntwo", id: "1", retry: 1000 }
    await Bun.sleep(60)
    yield { data: "", event: "empty" }
  }
  const app = new Hyper().get("/events", () => sse(source(), { keepAliveMs: 10 }))
  const events = []
  const inProcess = ((url: string, init: RequestInit) =>
    app.fetch(new Request(url, init))) as unknown as typeof fetch
  for await (const e of subscribe("/events", { baseUrl: "http://x", fetch: inProcess }))
    events.push(e)
  expect(events).toEqual([
    { type: "message", data: "one\ntwo", id: "1" },
    { type: "empty", data: "" },
  ])
})
