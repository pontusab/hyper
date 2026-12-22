import { describe, expect, test } from "bun:test"
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib"
import { Hyper, stream } from "@hyper/core"
import { compress } from "../index.ts"

const DECODE = { gzip: gunzipSync, br: brotliDecompressSync, zstd: zstdDecompressSync } as const
const plain = { headers: { "content-type": "text/plain" } }
const get = (app: Hyper, enc: string) =>
  app.fetch(new Request("http://x/", { headers: { "accept-encoding": enc } }))

describe.each(["gzip", "br", "zstd"] as const)("%s", (enc) => {
  test("a stream is compressed as it arrives", async () => {
    let release = () => {}
    async function* lines() {
      yield "first line\n"
      await new Promise<void>((r) => (release = r))
      yield "second line\n"
    }
    const app = new Hyper().use(compress()).get("/", () => stream(lines(), plain))
    const res = await get(app, enc)
    expect(res.headers.get("content-encoding")).toBe(enc)
    expect(res.headers.get("content-length")).toBeNull()
    expect(res.headers.get("vary")).toBe("Accept-Encoding")
    const reader = res.body!.getReader()
    // Hangs if the first chunk is held back until the second.
    const chunks = [(await reader.read()).value!]
    release()
    for (let s = await reader.read(); !s.done; s = await reader.read()) chunks.push(s.value)
    expect(DECODE[enc](Buffer.concat(chunks)).toString()).toBe("first line\nsecond line\n")
  })

  test("a real client can read it", async () => {
    async function* lines() {
      for (let i = 0; i < 200; i++) {
        if (i % 50 === 0) await Bun.sleep(1)
        yield `line ${i} ${"x".repeat(500)}\n`
      }
    }
    const app = new Hyper()
      .use(compress())
      .get("/", () => stream(lines(), plain))
      .build()
    const server = Bun.serve({ port: 0, routes: app.routes as never, fetch: app.fetch })
    try {
      const res = await fetch(server.url, { headers: { "accept-encoding": enc } })
      const text = await res.text()
      expect(text.split("\n")).toHaveLength(201)
      expect(text).toEndWith(`line 199 ${"x".repeat(500)}\n`)
    } finally {
      await server.stop(true)
    }
  })
})

test("the handler's stream stops when the client leaves", async () => {
  let stopped = false
  const body = new ReadableStream({
    async pull(c) {
      c.enqueue(new TextEncoder().encode("tick\n"))
      await Bun.sleep(5)
    },
    cancel() {
      stopped = true
    },
  })
  const app = new Hyper().use(compress()).get("/", () => new Response(body, plain))
  const reader = (await get(app, "gzip")).body!.getReader()
  await reader.read()
  await reader.cancel()
  await Bun.sleep(50)
  expect(stopped).toBe(true)
})

test("an error in the middle reaches the client as an error", async () => {
  async function* broken() {
    yield "start"
    await Bun.sleep(5)
    throw new Error("source failed")
  }
  const app = new Hyper().use(compress()).get("/", () => stream(broken(), plain))
  const res = await get(app, "gzip")
  await expect(res.bytes()).rejects.toThrow("source failed")
})

test("a complete body keeps its length and the size threshold", async () => {
  const app = new Hyper()
    .use(compress())
    .get("/", () => new Response("x".repeat(5000), { headers: { ...plain.headers, etag: '"v1"' } }))
    .get("/small", () => new Response("tiny", plain))
    .get("/empty", () => new Response("", plain))
  const big = await get(app, "gzip")
  expect(Number(big.headers.get("content-length"))).toBe((await big.bytes()).byteLength)
  expect(big.headers.get("etag")).toBe('W/"v1"')
  const at = (path: string) =>
    app.fetch(new Request(`http://x${path}`, { headers: { "accept-encoding": "gzip" } }))
  const small = await at("/small")
  expect(small.headers.get("content-encoding")).toBeNull()
  expect(await small.text()).toBe("tiny")
  expect(await (await at("/empty")).text()).toBe("")
})
