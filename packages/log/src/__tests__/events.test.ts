import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hyper, HyperError } from "@hyper/core"
import {
  type HyperLogPluginConfig,
  type LogBuilder,
  axiomDrain,
  fileDrain,
  log,
  memoryDrain,
  redact,
} from "../index.ts"

/** Handle one request and return the events it logged. */
async function events(
  handler: (log: LogBuilder) => unknown,
  config: HyperLogPluginConfig = {},
  headers: HeadersInit = {},
) {
  const drain = memoryDrain()
  const app = new Hyper().use(log({ drains: [drain], ...config })).get("/", ({ ctx }) => {
    handler((ctx as unknown as { log: LogBuilder }).log)
    return {}
  })
  const res = await app.fetch(new Request("http://local/", { headers }))
  return { status: res.status, events: drain.events as Record<string, any>[] }
}

describe("the request event", () => {
  test("still follows after info(), warn(), and error()", async () => {
    const out = await events((l) => {
      l.set({ tenant: "acme" })
      l.info("one", { step: 1 })
      l.warn("two")
      l.error("three")
    })
    expect(out.events.map((e) => [e.level, e.msg, e.tenant, e.step, e.status])).toEqual([
      ["info", "one", "acme", 1, undefined],
      ["warn", "two", "acme", undefined, undefined],
      ["error", "three", "acme", undefined, undefined],
      ["info", "request", "acme", undefined, 200],
    ])
  })

  test("a declared error is a warning with its status, anything else an error", async () => {
    const quiet = await events(() => {
      throw new HyperError({ status: 404, message: "gone", code: "not_found" })
    })
    expect(quiet.events).toHaveLength(1)
    expect(quiet.events[0]).toMatchObject({
      level: "warn",
      status: 404,
      err: { code: "not_found" },
    })
    expect(quiet.events[0]!.err.stack).toBeUndefined()
    const loud = await events(() => {
      throw new Error("boom")
    })
    expect(loud.events[0]).toMatchObject({ level: "error", status: 500 })
    expect(loud.events[0]!.err.stack).toContain("boom")
  })

  test("nothing a handler logs can fail the request", async () => {
    const loop: Record<string, unknown> = { a: 1 }
    loop.self = loop
    const cyclic = await events((l) => l.set({ loop }))
    expect(cyclic.status).toBe(200)
    expect(cyclic.events[0]!.loop).toEqual({ a: 1, self: "[Circular]" })
    const throwing = await events((l) =>
      l.set({
        bad: {
          get x() {
            throw new Error("getter")
          },
        },
      }),
    )
    expect(throwing.status).toBe(200)
    expect(throwing.events[0]!.log_error).toContain("getter")
    const drain = await events(() => {}, {
      drains: [
        {
          name: "bad",
          write() {
            throw new Error("full")
          },
        },
      ],
    })
    expect(drain.status).toBe(200)
  })

  test("headers are only logged on request, without the secret ones", async () => {
    const headers = { authorization: "Bearer x", cookie: "a=b", accept: "text/plain" }
    expect((await events(() => {}, {}, headers)).events[0]!.headers).toBeUndefined()
    const logged = (await events(() => {}, { includeHeaders: true }, headers)).events[0]!.headers
    expect(logged).toMatchObject({
      authorization: "[REDACTED]",
      cookie: "[REDACTED]",
      accept: "text/plain",
    })
  })

  test("level and sampling drop events, keep() saves them", async () => {
    expect((await events(() => {}, { level: "warn" })).events).toEqual([])
    expect((await events(() => {}, { sampleRate: 0 })).events).toEqual([])
    const kept = await events(() => {}, { sampleRate: 0, keep: (e) => e.status === 200 })
    expect(kept.events).toHaveLength(1)
  })
})

describe("redact()", () => {
  test("writes values JSON would lose", () => {
    const error = Object.assign(new TypeError("bad", { cause: "disk" }), { code: "E1" })
    const out = redact({
      at: new Date(0),
      url: new URL("http://a.test/x"),
      big: 2n ** 70n,
      map: new Map<string, unknown>([
        ["a", 1],
        ["token", "t"],
      ]),
      set: new Set([1, 2]),
      bytes: new Uint8Array(1000),
      error,
    }) as Record<string, any>
    expect(out).toMatchObject({
      at: "1970-01-01T00:00:00.000Z",
      url: "http://a.test/x",
      big: "1180591620717411303424",
      map: { a: 1, token: "[REDACTED]" },
      set: [1, 2],
      bytes: "[1000 bytes]",
      error: { name: "TypeError", message: "bad", cause: "disk", code: "E1" },
    })
    expect(() => JSON.stringify(out)).not.toThrow()
  })

  test("masks at any depth and in any case, by key or by path", () => {
    const input = { a: [{ Password: "x", ok: 1 }], user: { email: "e", id: 1 }, email: "keep" }
    expect(redact(input)).toEqual({
      a: [{ Password: "[REDACTED]", ok: 1 }],
      user: { email: "e", id: 1 },
      email: "keep",
    })
    expect(redact(input, ["user.email", "a[0].ok"])).toEqual({
      a: [{ Password: "x", ok: "[REDACTED]" }],
      user: { email: "[REDACTED]", id: 1 },
      email: "keep",
    })
    expect(input.a[0]!.Password).toBe("x")
  })

  test("matches underscore, hyphen and camelCase spellings of redacted names", () => {
    const out = redact({
      accessToken: "a1",
      "access-token": "a2",
      refreshToken: "a3",
      idToken: "a4",
      clientSecret: "a5",
      privateKey: "a6",
      xApiKey: "a7",
      user: { accessToken: "a8", client_secret: "a9", safe: "ok" },
    })
    expect(out).toEqual({
      accessToken: "[REDACTED]",
      "access-token": "[REDACTED]",
      refreshToken: "[REDACTED]",
      idToken: "[REDACTED]",
      clientSecret: "[REDACTED]",
      privateKey: "[REDACTED]",
      xApiKey: "[REDACTED]",
      user: { accessToken: "[REDACTED]", client_secret: "[REDACTED]", safe: "ok" },
    })
  })

  test("matches custom paths regardless of underscore and hyphen spelling", () => {
    expect(
      redact({ user: { emailAddress: "e", "api-key": "k" } }, [
        "user.email_address",
        "user.api_key",
      ]),
    ).toEqual({
      user: { emailAddress: "[REDACTED]", "api-key": "[REDACTED]" },
    })
  })

  test("the same object twice isn't a cycle", () => {
    const shared = { a: 1 }
    expect(redact({ x: shared, y: shared })).toEqual({ x: { a: 1 }, y: { a: 1 } })
  })

  test("guards against __proto__ pollution and caps recursion depth", () => {
    const payload = JSON.parse('{"__proto__":{"polluted":true,"password":"secret"},"ok":1}')
    const out = redact(payload) as Record<string, unknown>
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(Object.hasOwn(out, "__proto__")).toBe(true)
    expect((out as Record<string, Record<string, unknown>>)["__proto__"]!.password).toBe(
      "[REDACTED]",
    )

    let deep: Record<string, unknown> = { leaf: true }
    for (let i = 0; i < 40; i++) deep = { next: deep }
    const masked = redact(deep) as Record<string, unknown>
    let cursor: unknown = masked
    let sawMaxDepth = false
    for (let i = 0; i < 40; i++) {
      if (cursor === "[MaxDepth]") {
        sawMaxDepth = true
        break
      }
      cursor = (cursor as Record<string, unknown>).next
    }
    expect(sawMaxDepth).toBe(true)
  })

  test("builder prevents clobbering core envelope keys and guards __proto__", async () => {
    const payload = JSON.parse('{"__proto__":{"polluted":true}}')
    const out = await events((l) => {
      l.set({ ts: "evil", level: "fatal", msg: "spoofed", ok: true })
      l.set(payload)
    })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(out.events[0]!.level).toBe("info")
    expect(out.events[0]!.msg).toBe("request")
    expect(out.events[0]!.ts).not.toBe("evil")
    expect(out.events[0]!.ok).toBe(true)
  })
})

describe("drains", () => {
  let dir = ""
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "hyper-log-"))
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))

  test("fileDrain appends, in order, to what's already there", async () => {
    const path = join(dir, "app.log")
    await Bun.write(path, '{"old":true}\n')
    const drain = fileDrain(path)
    const event = (n: number) => ({ ts: "", level: "info", n }) as const
    await drain.write(event(1))
    await Promise.all(Array.from({ length: 50 }, (_, i) => drain.write(event(i + 2))))
    const lines = (await Bun.file(path).text()).trimEnd().split("\n")
    expect(lines[0]).toBe('{"old":true}')
    expect(lines.slice(1).map((l) => JSON.parse(l).n)).toEqual(
      Array.from({ length: 51 }, (_, i) => i + 1),
    )
  })

  test("fileDrain recovers after a failed write", async () => {
    const drain = fileDrain(join(dir, "later", "app.log"))
    const event = { ts: "", level: "info" } as const
    await expect(Promise.resolve(drain.write(event))).rejects.toThrow()
    await Bun.write(join(dir, "later", "x"), "")
    await drain.write(event)
    expect(await Bun.file(join(dir, "later", "app.log")).text()).toContain("info")
  })

  test("axiomDrain batches, and flush() sends the rest", async () => {
    const sent: string[] = []
    const mock = spyOn(globalThis, "fetch").mockImplementation((async (
      _url: string,
      init: RequestInit,
    ) => {
      sent.push(init.body as string)
      return new Response("{}")
    }) as never)
    try {
      const drain = axiomDrain({ dataset: "d", token: "t", batchSize: 2, flushIntervalMs: 10_000 })
      for (const n of [1, 2, 3]) drain.write({ ts: "", level: "info", n })
      await drain.flush!()
      expect(sent.map((b) => b.split("\n").map((l) => JSON.parse(l).n))).toEqual([[1, 2], [3]])
    } finally {
      mock.mockRestore()
    }
  })

  test("axiomDrain rejects empty credentials, encodes dataset, bounds queue/concurrency, and supports asyncDispose", async () => {
    expect(() => axiomDrain({ dataset: "", token: "t" })).toThrow(/dataset/)
    expect(() => axiomDrain({ dataset: "d", token: "   " })).toThrow(/token/)

    let inFlight = 0
    let maxSeenInFlight = 0
    let seenUrl = ""
    let sawSignal = false
    let bodyCancelled = false
    const mock = spyOn(globalThis, "fetch").mockImplementation((async (
      url: string,
      init: RequestInit,
    ) => {
      seenUrl = url
      sawSignal = init.signal instanceof AbortSignal
      inFlight += 1
      maxSeenInFlight = Math.max(maxSeenInFlight, inFlight)
      await Bun.sleep(15)
      inFlight -= 1
      const stream = new ReadableStream({
        cancel() {
          bodyCancelled = true
        },
      })
      return new Response(stream)
    }) as never)
    try {
      await using drain = axiomDrain({
        dataset: "prod/logs?x=1",
        token: "secret-tok",
        batchSize: 1,
        maxQueueSize: 5,
        maxInFlight: 2,
        timeoutMs: 2_000,
      })
      for (let i = 0; i < 10; i++) {
        drain.write({ ts: "", level: "info", i })
      }
    } finally {
      mock.mockRestore()
    }
    expect(seenUrl).toBe("https://api.axiom.co/v1/datasets/prod%2Flogs%3Fx%3D1/ingest")
    expect(sawSignal).toBe(true)
    expect(bodyCancelled).toBe(true)
    expect(maxSeenInFlight).toBeLessThanOrEqual(2)
  })

  test("fileDrain enforces maxPendingBytes cap and supports asyncDispose", async () => {
    const path = join(dir, "capped.log")
    {
      await using drain = fileDrain(path, { maxPendingBytes: 120 })
      // Oversized single line (> 120 bytes) is dropped instead of growing unboundedly.
      await drain.write({ ts: "", level: "info", big: "x".repeat(200) })
      await drain.write({ ts: "", level: "info", ok: true })
    }
    const content = await Bun.file(path).text()
    expect(content).toContain('"ok":true')
    expect(content).not.toContain("xxxxxxxx")
  })
})
