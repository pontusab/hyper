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

  test("the same object twice isn't a cycle", () => {
    const shared = { a: 1 }
    expect(redact({ x: shared, y: shared })).toEqual({ x: { a: 1 }, y: { a: 1 } })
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
})
