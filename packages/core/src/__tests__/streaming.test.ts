import { describe, expect, test } from "bun:test"
import { Hyper, sse, stream } from "../index.ts"

/** Counts what a source was asked for, and whether it was told to stop. */
function counter(limit = Number.POSITIVE_INFINITY) {
  const seen = { produced: 0, stopped: false }
  async function* source() {
    try {
      while (seen.produced < limit) yield { data: String(seen.produced++) }
    } finally {
      seen.stopped = true
    }
  }
  return { seen, source }
}

describe("sse() and stream()", () => {
  test("write every event, then end", async () => {
    const { seen, source } = counter(3)
    expect(await sse(source()).text()).toBe("data: 0\n\ndata: 1\n\ndata: 2\n\n")
    expect(seen.stopped).toBe(true)
    async function* parts() {
      yield "a"
      yield new TextEncoder().encode("b")
    }
    expect(await stream(parts()).text()).toBe("ab")
  })

  test("a slow reader doesn't make the server buffer everything", async () => {
    const { seen, source } = counter()
    const reader = sse(source()).body!.getReader()
    await reader.read()
    await Bun.sleep(5)
    const { produced } = seen
    expect(produced).toBeLessThan(200) // About 1 KB of small events.
    await Bun.sleep(5)
    expect(seen.produced).toBe(produced)
    await reader.cancel()
    await Bun.sleep(1)
    expect(seen.stopped).toBe(true)
  })

  test("large chunks aren't read ahead of the client", async () => {
    let produced = 0
    async function* source() {
      for (;;) {
        produced++
        yield new Uint8Array(64 * 1024)
      }
    }
    const reader = stream(source()).body!.getReader()
    await reader.read()
    await Bun.sleep(5)
    expect(produced).toBeLessThanOrEqual(2)
    await reader.cancel()
  })

  test("what was sent before a failure still arrives, however late it's read", async () => {
    async function* source() {
      for (let i = 0; i < 5; i++) yield String(i)
      throw new Error("lost connection")
    }
    const reader = stream(source()).body!.getReader()
    await Bun.sleep(5)
    let text = ""
    for (let i = 0; i < 5; i++) text += new TextDecoder().decode((await reader.read()).value)
    expect(text).toBe("01234")
    await expect(reader.read()).rejects.toThrow("lost connection")
  })

  test("one timer covers all events, and it's cleared when they end", async () => {
    const { setInterval: start, clearInterval: clear } = globalThis
    let started = 0
    let cleared = 0
    globalThis.setInterval = ((...args: Parameters<typeof start>) => {
      started++
      return start(...args)
    }) as typeof start
    globalThis.clearInterval = ((id: Parameters<typeof clear>[0]) => {
      cleared++
      clear(id)
    }) as typeof clear
    try {
      await sse(counter(500).source()).text()
    } finally {
      globalThis.setInterval = start
      globalThis.clearInterval = clear
    }
    expect([started, cleared]).toEqual([1, 1])
  })

  test("an event can't add fields or events of its own", async () => {
    async function* source() {
      yield { data: "a\nb\r\nc\rd", event: "x\ndata: evil", id: "1\n\n2" }
    }
    const text = await sse(source()).text()
    expect(text).toEndWith("data: a\ndata: b\ndata: c\ndata: d\n\n")
    expect(text.split("\n").filter((l) => l.startsWith("data: evil"))).toEqual([])
    expect(text.match(/\n\n/g)).toHaveLength(1)
  })

  test("a source that fails ends the stream with an error", async () => {
    async function* source() {
      yield { data: "1" }
      throw new Error("lost connection")
    }
    const reader = sse(source()).body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 1\n\n")
    await expect(reader.read()).rejects.toThrow("lost connection")
  })

  test("a client that disconnects from a live server stops the source", async () => {
    const seen = { produced: 0, stopped: false }
    const app = new Hyper().get("/", () =>
      sse(
        (async function* () {
          try {
            for (;;) {
              yield { data: String(seen.produced++) }
              await Bun.sleep(2)
            }
          } finally {
            seen.stopped = true
          }
        })(),
      ),
    )
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) })
    try {
      const abort = new AbortController()
      const res = await fetch(server.url, { signal: abort.signal })
      await res.body!.getReader().read()
      abort.abort()
      for (let i = 0; i < 100 && !seen.stopped; i++) await Bun.sleep(5)
      expect(seen.stopped).toBe(true)
    } finally {
      await server.stop(true)
    }
  })
})

describe("keeping an idle event stream open", () => {
  async function* oneThenWait(ms: number) {
    yield { data: "first" }
    await Bun.sleep(ms)
    yield { data: "second", retry: 3000, id: "2" }
  }

  test("a comment is sent while there's nothing else to send", async () => {
    const text = await sse(oneThenWait(130), { keepAliveMs: 30 }).text()
    expect(text).toMatch(/^data: first\n\n(: ping\n\n)+retry: 3000\nid: 2\ndata: second\n\n$/)
  })

  test("0 turns it off, and other options still apply", async () => {
    const res = sse(oneThenWait(60), { keepAliveMs: 0, headers: { "x-a": "b" }, status: 201 })
    expect(res.status).toBe(201)
    expect(res.headers.get("x-a")).toBe("b")
    expect(await res.text()).not.toContain("ping")
  })

  test("nothing piles up for a client that isn't reading, or after it leaves", async () => {
    let stopped = false
    async function* source() {
      try {
        yield { data: "first" }
        await Bun.sleep(200)
        yield { data: "second" }
      } finally {
        stopped = true
      }
    }
    const reader = sse(source(), { keepAliveMs: 5 }).body!.getReader()
    await reader.read()
    await Bun.sleep(100)
    const next = new TextDecoder().decode((await reader.read()).value)
    expect(next.split("ping").length - 1).toBeLessThanOrEqual(2)
    await reader.cancel()
    await Bun.sleep(150)
    expect(stopped).toBe(true)
  })

  test("the connection outlives Bun's idle timeout", async () => {
    const app = new Hyper().get("/", () => sse(oneThenWait(4500), { keepAliveMs: 500 })).build()
    const server = Bun.serve({ port: 0, idleTimeout: 2, fetch: app.fetch })
    try {
      const text = await (await fetch(server.url)).text()
      expect(text).toContain("data: second")
    } finally {
      await server.stop(true)
    }
  }, 15_000)
})
