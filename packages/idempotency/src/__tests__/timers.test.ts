import { afterEach, expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { idempotency } from "../index.ts"

const { setInterval: original } = globalThis
afterEach(() => {
  globalThis.setInterval = original
})

test("works where timers have no unref(), without leaving the key locked", async () => {
  // Cloudflare Workers and browsers return a number.
  globalThis.setInterval = ((...args: Parameters<typeof original>) =>
    Number(original(...args))) as unknown as typeof original
  let runs = 0
  const app = new Hyper()
    .use(idempotency())
    .post("/", () => String(++runs))
    .build()
  const send = () =>
    app.fetch(
      new Request("http://local/", {
        method: "POST",
        headers: { "idempotency-key": "k", authorization: "Bearer ann" },
      }),
    )

  expect(await (await send()).text()).toBe("1")
  expect(await (await send()).text()).toBe("1")
})
