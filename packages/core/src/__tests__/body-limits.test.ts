import { afterAll, describe, expect, spyOn, test } from "bun:test"
import { largestBodyLimit, serve } from "../adapters/bun.ts"
import { Hyper, clientIp, route } from "../index.ts"

const schema = {
  "~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value }) },
} as const

/** Sent in pieces, so there is no `content-length` to go by. */
function chunked(chunks: number, size: number): ReadableStream<Uint8Array> {
  let sent = 0
  return new ReadableStream({
    pull(c) {
      if (sent++ === chunks) c.close()
      else c.enqueue(new Uint8Array(size))
    },
  })
}

const app = new Hyper({ security: { bodyLimitBytes: 1000 } })
  .post("/login", ({ body }) => ({ size: (body as ArrayBuffer).byteLength }))
  .post("/large", { bodyLimitBytes: 5000 }, ({ body }) => ({
    size: (body as ArrayBuffer).byteLength,
  }))
  // Above the others, so that Hyper's limits answer instead of the server's.
  .post("/huge", { bodyLimitBytes: 100_000 }, () => ({}))
  .post("/small", { bodyLimitBytes: 10 }, () => ({}))
  .post("/raw", { bodyLimitBytes: 5000, rawBody: true }, async ({ req, body }) => ({
    size: (await req.bytes()).byteLength,
    parsed: body !== undefined,
    ip: clientIp(req) !== null,
  }))
  .post("/raw/:id", { bodyLimitBytes: 5000, rawBody: true }, async ({ req }) => ({
    text: await req.text(),
  }))
const server = serve(app.build(), { port: 0 })
afterAll(() => server.stop(true))

const VIA = {
  "app.fetch": (path: string, init: RequestInit) => app.fetch(new Request(`http://x${path}`, init)),
  listen: (path: string, init: RequestInit) =>
    fetch(`http://localhost:${server.port}${path}`, init),
}

describe.each(Object.entries(VIA))("%s", (name, send) => {
  const post = (path: string, body: BodyInit, type = "application/octet-stream") =>
    send(path, { method: "POST", body, headers: { "content-type": type } })

  test("a route's own limit replaces the app's, and only there", async () => {
    expect(await (await post("/large", new Uint8Array(4000))).json()).toEqual({ size: 4000 })
    expect((await post("/large", new Uint8Array(5001))).status).toBe(413)
    expect((await post("/login", new Uint8Array(4000))).status).toBe(413)
    expect((await post("/small", new Uint8Array(11))).status).toBe(413)
    expect((await post("/small", '{"a":"long enough"}', "application/json")).status).toBe(413)
  })

  test("the limits also hold for a body without a declared length", async () => {
    expect(await (await post("/large", chunked(4, 1000))).json()).toEqual({ size: 4000 })
    expect((await post("/large", chunked(6, 1000))).status).toBe(413)
    expect((await post("/login", chunked(4, 1000))).status).toBe(413)
  })

  test("a raw body reaches the handler unread", async () => {
    const res = await post("/raw", new Uint8Array(4000))
    expect(await res.json()).toEqual({ size: 4000, parsed: false, ip: name === "listen" })
    const text = await post("/raw/1", "{not json", "application/json")
    expect(await text.json()).toEqual({ text: "{not json" })
  })

  test("a raw body is still limited, declared or not", async () => {
    expect((await post("/raw", new Uint8Array(5001))).status).toBe(413)
    const res = await post("/raw", chunked(6, 1000))
    expect(res.status).toBe(413)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("body_too_large")
    const ok = await post("/raw", chunked(5, 1000))
    expect(await ok.json()).toEqual({ size: 5000, parsed: false, ip: name === "listen" })
  })
})

test("the server lets through what the most generous route allows", () => {
  expect(largestBodyLimit(app.build())).toBe(100_000)
  expect(app.maxRequestBodySize).toBe(100_000)
  expect(new Hyper({ maxRequestBodySize: 7 }).maxRequestBodySize).toBe(7)
})

test("a raw body arrives while the client is still sending", async () => {
  let firstChunk: (() => void) | undefined
  const seen = new Promise<void>((r) => (firstChunk = r))
  const streaming = new Hyper().post("/", { rawBody: true }, async ({ req }) => {
    let size = 0
    for await (const chunk of req.body!) {
      size += chunk.byteLength
      firstChunk?.()
    }
    return { size }
  })
  const live = serve(streaming.build(), { port: 0 })
  try {
    const body = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(new Uint8Array(10))
        await seen // never settles if the handler only starts once the body is complete
        c.enqueue(new Uint8Array(10))
        c.close()
      },
    })
    const res = await fetch(`http://localhost:${live.port}/`, { method: "POST", body })
    expect(await res.json()).toEqual({ size: 20 })
  } finally {
    await live.stop(true)
  }
})

test("mistakes are reported at startup", () => {
  expect(() => new Hyper().post("/", { rawBody: true, body: schema }, () => ({})).build()).toThrow(
    /rawBody.*body schema/,
  )
  expect(() => route.post("/").bodyLimit(-1)).toThrow(/non-negative/)
  expect(() => route.post("/").bodyLimit(Number.NaN)).toThrow(/non-negative/)
})

test("a client that sends too much doesn't fill the log", async () => {
  const printed = spyOn(console, "error").mockImplementation(() => {})
  const small = new Hyper({ security: { bodyLimitBytes: 3000 } }).post("/", () => ({}))
  const live = serve(small.build(), { port: 0 })
  try {
    const init = { method: "POST", body: chunked(6, 1000) }
    expect((await fetch(`http://localhost:${live.port}/`, init)).status).toBe(413)
    expect(printed).not.toHaveBeenCalled()
  } finally {
    printed.mockRestore()
    await live.stop(true)
  }
})
