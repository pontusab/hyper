import { afterAll, describe, expect, test } from "bun:test"
import { Hyper, notFound, ok } from "@hyper/core"
import { createClient } from "../client.ts"
import { subscribe } from "../sse.ts"
import { type FetchTransportConfig, fetchTransport } from "../transport.ts"

const app = new Hyper()
  .get("/search", ({ req }) => ({ search: new URL(req.url).search }))
  .get("/headers", ({ req }) => ({ type: req.headers.get("content-type") }))
  .post("/echo", async ({ req, body }) => ({
    type: req.headers.get("content-type"),
    body:
      body instanceof FormData
        ? await (body.get("file") as Blob).text()
        : body instanceof ArrayBuffer || ArrayBuffer.isView(body)
          ? [...new Uint8Array(body as ArrayBuffer)]
          : body,
  }))
  .get("/gone", () => notFound())
  .get("/empty", () => ok(null))
  .get("/bare", () => new Response(null))
  .get("/problem", () => problem({ code: "teapot", message: "I'm a teapot" }, 418))
  .get("/broken", () => new Response("<h1>Bad gateway", { status: 502, headers: json }))
  .listen(0)
const baseUrl = `http://localhost:${app.server!.port}`
afterAll(() => app.close())

const clientWith = (config: Partial<FetchTransportConfig> = {}) =>
  createClient(fetchTransport({ baseUrl, ...config }))
const client = clientWith()
const get = (path: string, query?: Record<string, unknown>) =>
  client.call({ method: "GET", path, ...(query && { query }) })
const post = (body: unknown, headers?: Record<string, string>) =>
  client.call<{ type: string; body: unknown }>({
    method: "POST",
    path: "/echo",
    body,
    ...(headers && { headers }),
  })

describe("sending", () => {
  test("lists repeat the key, and dates are ISO", async () => {
    const query = { tag: ["a", "b&c"], at: new Date(0), none: undefined, holes: [null, 1] }
    expect(await get("/search", query)).toEqual({
      search: "?tag=a&tag=b%26c&at=1970-01-01T00%3A00%3A00.000Z&holes=1",
    })
  })

  test("a request without a body has no content type, so browsers skip the preflight", async () => {
    expect(await get("/headers")).toEqual({ type: null })
  })

  test("a form keeps its files, even with a default content type", async () => {
    const form = new FormData()
    form.set("file", new Blob(["contents"]), "a.txt")
    expect((await post(form)).body).toBe("contents")
    expect((await post(form, { "content-type": "application/json" })).body).toBe("contents")
  })

  test("other body types", async () => {
    expect(await post({ a: 1 })).toEqual({ type: "application/json", body: { a: 1 } })
    expect((await post(new URLSearchParams({ a: "1" }))).body).toEqual({ a: "1" })
    expect((await post(new Uint8Array([0, 255]))).body).toEqual([0, 255])
    expect((await post("hello")).body).toBe("hello")
    expect((await post("hello", { "Content-Type": "text/plain" })).body).toBe("hello")
    expect((await post('{"a":1}', { "content-type": "application/json" })).body).toEqual({ a: 1 })
    const stream = new Blob(["streamed"]).stream()
    expect((await post(stream, { "content-type": "text/plain" })).body).toBe("streamed")
  })

  test("header names differing in case don't end up twice", async () => {
    const custom = clientWith({ headers: { "Content-Type": "text/plain" } })
    const sent = await custom.call<{ type: string }>({
      method: "POST",
      path: "/echo",
      body: "x",
      headers: { "content-type": "text/csv" },
    })
    expect(sent.type).toBe("text/csv")
  })

  test("a custom encoder decides about the body", async () => {
    const custom = clientWith({ encode: (body) => JSON.stringify({ wrapped: body }) })
    const sent = await custom.call({ method: "POST", path: "/echo", body: 1 })
    expect(sent).toEqual({ type: "application/json", body: { wrapped: 1 } })
  })

  test("rejects absolute and protocol-relative paths when baseUrl is configured", async () => {
    let called = false
    const spyFetch = (async () => {
      called = true
      return new Response("ok")
    }) as unknown as typeof fetch
    const guarded = fetchTransport({
      baseUrl: "https://api.example.com",
      headers: { authorization: "Bearer secret" },
      fetch: spyFetch,
    })
    for (const bad of [
      "https://evil.com/steal",
      "http://evil.com/steal",
      "HTTP://evil.com/steal",
      "//evil.com/steal",
      "/\\evil.com/steal",
      " https://evil.com/steal",
    ]) {
      await expect(guarded.request({ method: "GET", url: bad })).rejects.toThrow(/fetchTransport/)
    }
    expect(called).toBe(false)

    // Protocol-relative paths are rejected even when baseUrl is empty,
    // while intentional absolute http(s) URLs still work when baseUrl is empty.
    const relative = fetchTransport({ baseUrl: "", fetch: spyFetch })
    await expect(relative.request({ method: "GET", url: "//evil.com/x" })).rejects.toThrow(
      /protocol-relative/,
    )
    await expect(relative.request({ method: "GET", url: "javascript:alert(1)" })).rejects.toThrow(
      /unsupported URL scheme/,
    )
    const res = await relative.request({ method: "GET", url: "https://api.example.com/ok" })
    expect(res.status).toBe(200)
    expect(called).toBe(true)
  })
})

describe("receiving", () => {
  const failure = (path: string) =>
    get(path).then(
      () => null,
      (e: { status: number; code: string; message: string }) => [e.status, e.code, e.message],
    )

  test("errors keep their status without a readable body", async () => {
    expect(await failure("/gone")).toEqual([404, "unknown", "HTTP 404"])
    expect(await failure("/broken")).toEqual([502, "unknown", "HTTP 502"])
    expect(await failure("/problem")).toEqual([418, "teapot", "I'm a teapot"])
  })

  test("empty successes are undefined", async () => {
    expect(await get("/empty")).toBeUndefined()
    expect(await get("/bare")).toBeUndefined()
  })
})

describe("subscribe()", () => {
  const from = (response: Response) => (async () => response) as unknown as typeof fetch
  const collect = async (chunks: readonly string[]) => {
    const body = new ReadableStream({
      start(c) {
        for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk))
        c.close()
      },
    })
    const events = []
    for await (const e of subscribe("/", { fetch: from(new Response(body)) })) events.push(e)
    return events
  }

  test("an error status throws instead of looking like an empty stream", async () => {
    const events = subscribe("/", { fetch: from(new Response("no", { status: 401 })) })
    await expect(events.next()).rejects.toMatchObject({ message: "sse: HTTP 401", status: 401 })
  })

  test("CRLF, also when split at any byte", async () => {
    const text = "event: a\r\ndata: 1\r\ndata: 2\r\n\r\ndata: é\r\n\r\n"
    const expected = [
      { type: "a", data: "1\n2" },
      { type: "message", data: "é" },
    ]
    expect(await collect([text])).toEqual(expected)
    for (let i = 1; i < text.length; i++) {
      expect(await collect([text.slice(0, i), text.slice(i)])).toEqual(expected)
    }
    expect(await collect([...text])).toEqual(expected)
  })

  test("leaving the loop closes the connection", async () => {
    let cancelled = false
    const body = new ReadableStream({
      pull: (c) => c.enqueue(new TextEncoder().encode("data: x\n\n")),
      cancel: () => void (cancelled = true),
    })
    for await (const e of subscribe("/", { fetch: from(new Response(body)) })) {
      expect(e.data).toBe("x")
      break
    }
    expect(cancelled).toBe(true)
  })

  test("maxEventBytes cancels the reader and throws on oversized incomplete or complete events", async () => {
    let cancelled = false
    const endless = new ReadableStream({
      pull: (c) => c.enqueue(new TextEncoder().encode("data: " + "a".repeat(64))),
      cancel: () => void (cancelled = true),
    })
    const iter = subscribe("/", {
      fetch: from(new Response(endless)),
      maxEventBytes: 100,
    })
    await expect(iter.next()).rejects.toThrow(/maxEventBytes/)
    expect(cancelled).toBe(true)

    let cancelledComplete = false
    const singleBig = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(`data: ${"é".repeat(60)}\n\n`))
      },
      cancel: () => void (cancelledComplete = true),
    })
    const iter2 = subscribe("/", {
      fetch: from(new Response(singleBig)),
      maxEventBytes: 100,
    })
    await expect(iter2.next()).rejects.toThrow(/maxEventBytes/)
    expect(cancelledComplete).toBe(true)

    // Multiple small events in a single chunk under maxEventBytes succeed.
    const batched = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("data: 1\n\ndata: 2\n\n"))
        c.close()
      },
    })
    const got = []
    for await (const e of subscribe("/", {
      fetch: from(new Response(batched)),
      maxEventBytes: 12,
    })) {
      got.push(e.data)
    }
    expect(got).toEqual(["1", "2"])
  })
})

const json = { "content-type": "application/json" }
function problem(body: object, status: number): Response {
  const headers = { "content-type": "application/problem+json" }
  return new Response(JSON.stringify(body), { status, headers })
}
