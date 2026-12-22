import { describe, expect, test } from "bun:test"
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib"
import { app, route } from "@hyper/core"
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
