import { describe, expect, test } from "bun:test"
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib"
import { Hyper, app, middlewareTag, route } from "@hyper/core"
import { compress } from "../index.ts"

const BIG = "x".repeat(4096)

describe("@hyper/compress", () => {
  test("prefers zstd when client advertises it", async () => {
    const a = app({
      routes: [
        route
          .get("/t")
          .use(compress())
          .handle(() => new Response(BIG, { headers: { "content-type": "application/json" } })),
      ],
    })
    const res = await a.fetch(
      new Request("http://local/t", { headers: { "accept-encoding": "gzip, br, zstd" } }),
    )
    expect(res.headers.get("content-encoding")).toBe("zstd")
    const body = new Uint8Array(await res.arrayBuffer())
    expect(new TextDecoder().decode(zstdDecompressSync(body))).toBe(BIG)
  })

  test("falls back to brotli when zstd is disabled", async () => {
    const a = app({
      routes: [
        route
          .get("/t")
          .use(compress({ zstd: false }))
          .handle(() => new Response(BIG, { headers: { "content-type": "text/plain" } })),
      ],
    })
    const res = await a.fetch(
      new Request("http://local/t", { headers: { "accept-encoding": "zstd, br, gzip" } }),
    )
    expect(res.headers.get("content-encoding")).toBe("br")
    expect(middlewareTag(compress())).toBe("@hyper/compress")
  })

  test("gzips large text responses when accept-encoding allows", async () => {
    const a = app({
      routes: [
        route
          .get("/t")
          .use(compress({ brotli: false }))
          .handle(() => new Response(BIG, { headers: { "content-type": "text/plain" } })),
      ],
    })
    const res = await a.fetch(
      new Request("http://local/t", { headers: { "accept-encoding": "gzip" } }),
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
    const body = new Uint8Array(await res.arrayBuffer())
    expect(new TextDecoder().decode(gunzipSync(body))).toBe(BIG)
  })

  test("prefers brotli when client advertises it", async () => {
    const a = app({
      routes: [
        route
          .get("/t")
          .use(compress())
          .handle(() => new Response(BIG, { headers: { "content-type": "text/html" } })),
      ],
    })
    const res = await a.fetch(
      new Request("http://local/t", { headers: { "accept-encoding": "gzip, br" } }),
    )
    expect(res.headers.get("content-encoding")).toBe("br")
    const body = new Uint8Array(await res.arrayBuffer())
    expect(new TextDecoder().decode(brotliDecompressSync(body))).toBe(BIG)
  })

  test("skips binary content types", async () => {
    const a = app({
      routes: [
        route
          .get("/bin")
          .use(compress())
          .handle(
            () => new Response(new Uint8Array(4096), { headers: { "content-type": "image/png" } }),
          ),
      ],
    })
    const res = await a.fetch(
      new Request("http://local/bin", { headers: { "accept-encoding": "gzip" } }),
    )
    expect(res.headers.get("content-encoding")).toBeNull()
  })

  test("skips responses below threshold but still sets Vary", async () => {
    const a = app({
      routes: [
        route
          .get("/s")
          .use(compress({ threshold: 10_000 }))
          .handle(() => new Response("hi", { headers: { "content-type": "text/plain" } })),
      ],
    })
    const res = await a.fetch(
      new Request("http://local/s", { headers: { "accept-encoding": "gzip" } }),
    )
    expect(res.headers.get("content-encoding")).toBeNull()
    expect(res.headers.get("vary")).toContain("Accept-Encoding")
  })

  test("compresses direct JSON object and plain string returns synchronously", async () => {
    const bigObj = { data: "x".repeat(4096) }
    const a = app({
      routes: [
        route
          .get("/json")
          .use(compress())
          .handle(() => bigObj),
        route
          .get("/small")
          .use(compress())
          .handle(() => "hi"),
        route
          .get("/cl-small")
          .use(compress())
          .handle(
            () =>
              new Response("short", {
                headers: { "content-type": "text/plain", "content-length": "5" },
              }),
          ),
      ],
    })

    const rJson = await a.fetch(
      new Request("http://local/json", { headers: { "accept-encoding": "zstd" } }),
    )
    expect(rJson.headers.get("content-encoding")).toBe("zstd")
    expect(rJson.headers.get("vary")).toContain("Accept-Encoding")
    const decoded = new TextDecoder().decode(
      zstdDecompressSync(new Uint8Array(await rJson.arrayBuffer())),
    )
    expect(JSON.parse(decoded)).toEqual(bigObj)

    const rSmall = await a.fetch(
      new Request("http://local/small", { headers: { "accept-encoding": "gzip" } }),
    )
    expect(rSmall.headers.get("content-encoding")).toBeNull()
    expect(rSmall.headers.get("vary")).toContain("Accept-Encoding")
    expect(await rSmall.text()).toBe("hi")

    const rClSmall = await a.fetch(
      new Request("http://local/cl-small", { headers: { "accept-encoding": "gzip" } }),
    )
    expect(rClSmall.headers.get("content-encoding")).toBeNull()
    expect(rClSmall.headers.get("vary")).toContain("Accept-Encoding")
    expect(await rClSmall.text()).toBe("short")
  })
})

describe("negotiation and responses left alone", () => {
  const send = (res: () => unknown, encodings: string, opts = {}) =>
    new Hyper()
      .use(compress(opts))
      .get("/", res as never)
      .fetch(new Request("http://local/", { headers: { "accept-encoding": encodings } }))
  const text = (headers: Record<string, string> = {}, status = 200) =>
    new Response(BIG, { status, headers: { "content-type": "text/plain", ...headers } })

  test.each([
    ["gzip;q=0", null],
    ["zstd;q=0, br;q=0, gzip", "gzip"],
    ["*;q=0", null],
    ["*", "zstd"],
    ["br;q=0, *", "zstd"],
    ["identity", null],
  ])("%p gives %p", async (header, expected) => {
    const res = await send(() => text(), header)
    expect(res.headers.get("content-encoding")).toBe(expected)
    if (expected === null) expect(await res.text()).toBe(BIG)
  })

  test("an event stream is sent as it happens", async () => {
    let finish = () => {}
    const res = await send(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("data: 1\n\n"))
              finish = () => c.close()
            },
          }),
          { headers: { "content-type": "text/event-stream; charset=utf-8" } },
        ),
      "gzip",
    )
    expect(res.headers.get("content-encoding")).toBeNull()
    const first = await res.body!.getReader().read()
    expect(new TextDecoder().decode(first.value)).toBe("data: 1\n\n")
    finish()
  })

  test("partial, no-transform, encoded, and empty responses are untouched", async () => {
    for (const res of [
      () => text({ "content-range": "bytes 0-4095/9000" }, 206),
      () => text({ "cache-control": "public, No-Transform" }),
    ]) {
      const out = await send(res, "gzip")
      expect(out.headers.get("content-encoding")).toBeNull()
      expect(await out.text()).toBe(BIG)
    }
    const encoded = await send(() => text({ "content-encoding": "br" }), "gzip")
    expect(encoded.headers.get("content-encoding")).toBe("br")
    const empty = await send(() => new Response(null, { status: 304 }), "gzip")
    expect(empty.status).toBe(304)
  })

  test("a strong ETag becomes weak, a weak one stays", async () => {
    expect((await send(() => text({ etag: '"v1"' }), "gzip")).headers.get("etag")).toBe('W/"v1"')
    expect((await send(() => text({ etag: 'W/"v1"' }), "gzip")).headers.get("etag")).toBe('W/"v1"')
    expect((await send(() => text({ etag: '"v1"' }), "identity")).headers.get("etag")).toBe('"v1"')
  })

  test("multi-byte text survives, with the right length", async () => {
    const body = "héllo wörld 🎉".repeat(200)
    const res = await send(() => body, "gzip")
    const bytes = await res.bytes()
    expect(res.headers.get("content-length")).toBe(String(bytes.length))
    expect(new TextDecoder().decode(gunzipSync(bytes))).toBe(body)
  })
})
