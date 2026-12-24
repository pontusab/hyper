import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hyper, setClientIp, sse } from "@hyper/core"
import { type IdempotencyConfig, idempotency, memoryStore } from "../index.ts"
import { sqliteIdempotency } from "../sqlite.ts"

let dir = ""
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "hyper-idem-"))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

function setup(make: () => Response | Promise<Response>, config: IdempotencyConfig = {}) {
  const seen = { calls: 0 }
  const app = new Hyper().use(idempotency(config)).post("/", () => {
    seen.calls++
    return make()
  })
  const post = () => {
    const req = new Request("http://local/", {
      method: "POST",
      headers: { "idempotency-key": "k" },
    })
    setClientIp(req, "198.51.100.20")
    return app.fetch(req)
  }
  return { seen, post }
}

const stores = [
  ["memory", () => memoryStore()],
  // The folder doesn't exist yet, as in a fresh project using the documented path.
  ["sqlite", () => sqliteIdempotency({ path: join(dir, crypto.randomUUID(), "i.sqlite") })],
] as const

describe.each(stores)("replays from the %s store", (_name, store) => {
  test("are byte for byte the same", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 1])
    for (const [body, type] of [
      [jpeg, "image/jpeg"],
      ["\ufeffhéllo", "text/plain"],
      [null, null],
    ] as const) {
      const { seen, post } = setup(
        () =>
          new Response(body, {
            status: body === null ? 204 : 201,
            headers: type === null ? {} : { "content-type": type },
          }),
        { store: store() },
      )
      const first = await post()
      const again = await post()
      expect(again.headers.get("idempotent-replayed")).toBe("true")
      expect(again.status).toBe(first.status)
      expect(again.headers.get("content-type")).toBe(first.headers.get("content-type"))
      expect(again.headers.get("x-hyper-body-encoding")).toBeNull()
      expect(await again.bytes()).toEqual(await first.bytes())
      expect(seen.calls).toBe(1)
    }
  })
})

test.each([
  [200, 1],
  [400, 1],
  [402, 1],
  [409, 2],
  [429, 2],
  [500, 2],
  [503, 2],
])("after a %d, a retry leaves the handler at %d calls", async (status, calls) => {
  const { seen, post } = setup(() => new Response("x", { status }))
  await post()
  expect((await post()).status).toBe(status)
  expect(seen.calls).toBe(calls)
})

test("a handler that throws can be retried", async () => {
  let fail = true
  const { post } = setup(() => {
    if (fail) throw new Error("db down")
    return new Response("done")
  })
  expect((await post()).status).toBe(500)
  fail = false
  expect(await (await post()).text()).toBe("done")
})

test("the lock outlives a slow handler, and its length is configurable", async () => {
  const asked: number[] = []
  const store = memoryStore()
  const spy = {
    ...store,
    lock: (key: string, ms: number) => {
      asked.push(ms)
      return store.lock(key, ms)
    },
  }
  await setup(() => new Response("x"), { store: spy }).post()
  await setup(() => new Response("x"), {
    store: { ...spy, get: () => undefined },
    lockMs: 9,
  }).post()
  expect(asked).toEqual([5 * 60 * 1000, 9])
})

test("an event stream is passed on instead of waited for", async () => {
  const { post } = setup(() =>
    sse(
      (async function* () {
        yield { data: "1" }
        await new Promise(() => {})
      })(),
    ),
  )
  const reader = (await post()).body!.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 1\n\n")
})
