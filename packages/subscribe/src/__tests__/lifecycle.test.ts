import { describe, expect, test } from "bun:test"
import { Hyper, app } from "@hyper/core"
import { type SubscribeHandler, collect, subscribe } from "../index.ts"

const open = (handler: SubscribeHandler<unknown>, init?: RequestInit) =>
  app({ routes: [subscribe("/s", handler)] }).fetch(new Request("http://local/s", init))

/** Sends one event, then waits until it's told to stop. */
function waiting() {
  const seen = { aborted: false, cleaned: false }
  const handler: SubscribeHandler<number> = async function* ({ signal }) {
    try {
      yield { data: 1 }
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        signal.addEventListener("abort", () => resolve())
      })
      seen.aborted = signal.aborted
    } finally {
      seen.cleaned = true
    }
  }
  return { seen, handler }
}

describe("subscribe() lifecycle", () => {
  test("the signal fires when the reader goes away", async () => {
    const { seen, handler } = waiting()
    const reader = (await open(handler)).body!.getReader()
    await reader.read()
    void reader.read()
    await Bun.sleep(1)
    await reader.cancel()
    await Bun.sleep(5)
    expect(seen).toEqual({ aborted: true, cleaned: true })
  })

  test("the signal fires when the request is aborted", async () => {
    const { seen, handler } = waiting()
    const abort = new AbortController()
    const reader = (await open(handler, { signal: abort.signal })).body!.getReader()
    await reader.read()
    abort.abort()
    await reader.read()
    expect(seen).toEqual({ aborted: true, cleaned: true })
  })

  test("any kind of data can be sent", async () => {
    const res = await open(async function* () {
      yield { data: undefined }
      yield { data: null }
      yield { data: 0, id: "7" }
      yield { data: "two\nlines", event: "text" }
    })
    expect(await res.text()).toBe(
      "data: null\n\ndata: null\n\nid: 7\ndata: 0\n\nevent: text\ndata: two\ndata: lines\n\n",
    )
  })

  test("collect() stops the generator, and asks for nothing when n is 0", async () => {
    let started = false
    let stopped = false
    const handler = async function* () {
      started = true
      try {
        for (let i = 0; ; i++) yield { data: i }
      } finally {
        stopped = true
      }
    }
    expect(await collect(handler, 0)).toEqual([])
    expect(started).toBe(false)
    expect(await collect(handler, 2)).toHaveLength(2)
    expect(stopped).toBe(true)
  })

  test("collect() aborts signal before breaking so signal-waiting finally blocks do not deadlock", async () => {
    let abortedInFinally = false
    const handler: SubscribeHandler<number> = async function* ({ signal }) {
      try {
        yield { data: 1 }
        yield { data: 2 }
      } finally {
        abortedInFinally = signal.aborted
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener("abort", () => resolve(), { once: true })
        })
      }
    }
    const items = await collect(handler, 1)
    expect(items).toEqual([{ data: 1 }])
    expect(abortedInFinally).toBe(true)
  })
})

test("a stream can continue where the client left off", async () => {
  const feed = subscribe(
    "/feed",
    async function* ({ lastEventId }) {
      const from = lastEventId === null ? 1 : Number(lastEventId) + 1
      yield { data: from, id: String(from), retry: 500 }
    },
    { keepAliveMs: 0 },
  )
  const app = new Hyper().use([feed])
  const get = async (headers: Record<string, string>) =>
    (await app.fetch(new Request("http://x/feed", { headers }))).text()
  expect(await get({})).toBe("retry: 500\nid: 1\ndata: 1\n\n")
  expect(await get({ "last-event-id": "41" })).toBe("retry: 500\nid: 42\ndata: 42\n\n")
})
