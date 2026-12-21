import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { Hyper, ok } from "@hyper/core"
import { staticPlugin } from "../index.ts"

describe("@hyper/static", () => {
  let root = ""

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "hyper-static-"))
    await writeFile(join(root, "index.html"), "<h1>Hello Hyper</h1>")
    await writeFile(join(root, "app.js"), "console.log('hi');")
    await writeFile(join(root, "app.js.gz"), gzipSync(Buffer.from("console.log('hi');")))
    await writeFile(join(root, ".env"), "SECRET=1")
    await mkdir(join(root, "sub"), { recursive: true })
    await writeFile(join(root, "sub", "data.txt"), "0123456789abcdef")
  })

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true })
  })

  test("serves index.html, files, ETag 304, and falls through to API routes", async () => {
    const app = new Hyper()
      .use(staticPlugin({ root, maxAge: 3600, immutable: true }))
      .get("/api/ping", () => ok({ pong: true }))

    const home = await app.fetch(new Request("http://local/"))
    expect(home.status).toBe(200)
    expect(await home.text()).toBe("<h1>Hello Hyper</h1>")
    expect(home.headers.get("cache-control")).toBe("public, max-age=3600, immutable")
    const etag = home.headers.get("etag")
    expect(etag).toBeTruthy()

    const cached = await app.fetch(
      new Request("http://local/", { headers: { "if-none-match": etag! } }),
    )
    expect(cached.status).toBe(304)
    expect(await cached.text()).toBe("")

    const api = await app.fetch(new Request("http://local/api/ping"))
    expect(api.status).toBe(200)
    expect(await api.json()).toEqual({ pong: true })
  })

  test("supports prefix mounting and precompressed sidecar negotiation", async () => {
    const app = new Hyper().use(staticPlugin({ root, prefix: "/assets", precompressed: true }))

    const res = await app.fetch(
      new Request("http://local/assets/app.js", {
        headers: { "accept-encoding": "gzip, deflate" },
      }),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("content-encoding")).toBe("gzip")
    expect(res.headers.get("vary")).toContain("Accept-Encoding")
  })

  test("supports HTTP Range (206) and invalid Range (416)", async () => {
    const app = new Hyper().use(staticPlugin({ root }))

    const partial = await app.fetch(
      new Request("http://local/sub/data.txt", { headers: { range: "bytes=2-5" } }),
    )
    expect(partial.status).toBe(206)
    expect(partial.headers.get("content-range")).toBe("bytes 2-5/16")
    expect(await partial.text()).toBe("2345")

    const badRange = await app.fetch(
      new Request("http://local/sub/data.txt", { headers: { range: "bytes=999-1000" } }),
    )
    expect(badRange.status).toBe(416)
    expect(badRange.headers.get("content-range")).toBe("bytes */16")
  })

  test("blocks dotfiles and path traversal by default", async () => {
    const app = new Hyper().use(staticPlugin({ root }))

    const dot = await app.fetch(new Request("http://local/.env"))
    expect(dot.status).toBe(403)

    const trav = await app.fetch(new Request("http://local/sub/%2e%2e%2f%2e%2e%2fpackage.json"))
    expect(trav.status).toBe(403)
  })

  test("SPA fallback serves index.html for client routes but not missing assets", async () => {
    const app = new Hyper().use(staticPlugin({ root, spa: true }))

    const routeRes = await app.fetch(new Request("http://local/dashboard/settings"))
    expect(routeRes.status).toBe(200)
    expect(await routeRes.text()).toBe("<h1>Hello Hyper</h1>")

    const missingAsset = await app.fetch(new Request("http://local/missing.js"))
    expect(missingAsset.status).toBe(404)
  })

  test("HEAD returns headers with empty body", async () => {
    const app = new Hyper().use(staticPlugin({ root }))
    const head = await app.fetch(new Request("http://local/sub/data.txt", { method: "HEAD" }))
    expect(head.status).toBe(200)
    expect(head.headers.get("content-length")).toBe("16")
    expect(await head.text()).toBe("")
  })
})
