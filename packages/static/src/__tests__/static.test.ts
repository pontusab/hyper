import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { Hyper, ok } from "@hyper/core"
import { staticFiles } from "../index.ts"

describe("@hyper/static", () => {
  let root = ""

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "hyper-static-"))
    await writeFile(join(root, "index.html"), "<h1>Hello Hyper</h1>")
    const js = "console.log('hi');".repeat(100)
    await writeFile(join(root, "app.js"), js)
    await writeFile(join(root, "app.js.gz"), gzipSync(js))
    await writeFile(join(root, ".env"), "SECRET=1")
    await mkdir(join(root, "sub"), { recursive: true })
    await writeFile(join(root, "sub", "data.txt"), "0123456789abcdef")
  })

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true })
  })

  test("serves index.html, files, ETag 304, and falls through to API routes", async () => {
    const app = new Hyper()
      .use(staticFiles({ root, maxAge: 3600, immutable: true }))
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
    const app = new Hyper().use(staticFiles({ root, prefix: "/assets", precompressed: true }))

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
    const app = new Hyper().use(staticFiles({ root }))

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
    const app = new Hyper().use(staticFiles({ root }))

    const dot = await app.fetch(new Request("http://local/.env"))
    expect(dot.status).toBe(403)

    const trav = await app.fetch(new Request("http://local/sub/%2e%2e%2f%2e%2e%2fpackage.json"))
    expect(trav.status).toBe(403)
  })

  test("SPA fallback serves index.html for client routes but not missing assets", async () => {
    const app = new Hyper().use(staticFiles({ root, spa: true }))

    const routeRes = await app.fetch(new Request("http://local/dashboard/settings"))
    expect(routeRes.status).toBe(200)
    expect(await routeRes.text()).toBe("<h1>Hello Hyper</h1>")

    const missingAsset = await app.fetch(new Request("http://local/missing.js"))
    expect(missingAsset.status).toBe(404)
  })

  test("HEAD returns headers with empty body", async () => {
    const app = new Hyper().use(staticFiles({ root }))
    const head = await app.fetch(new Request("http://local/sub/data.txt", { method: "HEAD" }))
    expect(head.status).toBe(200)
    expect(head.headers.get("content-length")).toBe("16")
    expect(await head.text()).toBe("")
  })

  describe("precompressed", () => {
    const get = async (path: string, encodings: string) =>
      new Hyper()
        .use(staticFiles({ root, precompressed: true }))
        .fetch(new Request(`http://local/${path}`, { headers: { "accept-encoding": encodings } }))

    beforeAll(async () => {
      await writeFile(join(root, "a.css"), "x".repeat(1000))
      await writeFile(join(root, "a.css.zst"), "z".repeat(300))
      await writeFile(join(root, "a.css.br"), "b".repeat(200))
      await writeFile(join(root, "a.css.gz"), "g".repeat(400))
      await writeFile(join(root, "big.css"), "x".repeat(10))
      await writeFile(join(root, "big.css.gz"), "g".repeat(50))
      await writeFile(join(root, "old.css"), "new".repeat(100))
      await writeFile(join(root, "old.css.gz"), "stale")
      const past = new Date(Date.now() - 60_000)
      await utimes(join(root, "old.css.gz"), past, past)
    })

    test("serves the smallest file the client accepts", async () => {
      expect((await get("a.css", "gzip, br, zstd")).headers.get("content-encoding")).toBe("br")
      expect((await get("a.css", "gzip, zstd")).headers.get("content-encoding")).toBe("zstd")
      expect((await get("a.css", "*")).headers.get("content-encoding")).toBe("br")
      const res = await get("a.css", "gzip")
      expect(res.headers.get("content-type")).toContain("text/css")
      expect(res.headers.get("content-length")).toBe("400")
    })

    test("q=0 refuses an encoding", async () => {
      expect((await get("a.css", "br;q=0, gzip")).headers.get("content-encoding")).toBe("gzip")
      const none = await get("a.css", "br;q=0, gzip;q=0")
      expect(none.headers.get("content-encoding")).toBeNull()
      expect(none.headers.get("vary")).toBe("Accept-Encoding")
      expect(await none.text()).toBe("x".repeat(1000))
    })

    test("ignores files older or bigger than the original", async () => {
      expect(await (await get("old.css", "gzip")).text()).toBe("new".repeat(100))
      expect((await get("big.css", "gzip")).headers.get("content-encoding")).toBeNull()
    })

    test("each encoding has its own ETag", async () => {
      const tags = await Promise.all(
        ["br", "gzip", "identity"].map(async (e) => (await get("a.css", e)).headers.get("etag")),
      )
      expect(new Set(tags).size).toBe(3)
    })
  })

  test("refuses dotfiles, and hides them with dotfiles: ignore", async () => {
    for (const path of ["/.env", "/%2eenv", "/sub/.git/config"]) {
      const res = await new Hyper()
        .use(staticFiles({ root }))
        .fetch(new Request(`http://local${path}`))
      expect(res.status, path).toBe(403)
    }
    const hidden = await new Hyper()
      .use(staticFiles({ root, dotfiles: "ignore" }))
      .fetch(new Request("http://local/.env"))
    expect(hidden.status).toBe(404)
  })

  test("a null byte or broken escape is refused, not a crash", async () => {
    const app = new Hyper().use(staticFiles({ root }))
    for (const path of ["/index.html%00.js", "/%E0%A4%A"]) {
      const res = await app.fetch(new Request(`http://local${path}`))
      expect(res.status, path).toBeGreaterThanOrEqual(400)
      expect(res.status, path).toBeLessThan(500)
    }
  })

  test("a prefix only matches whole segments", async () => {
    const app = new Hyper().use(staticFiles({ root, prefix: "/assets" }))
    expect((await app.fetch(new Request("http://local/assets/app.js"))).status).toBe(200)
    expect((await app.fetch(new Request("http://local/assetsapp.js"))).status).toBe(404)
    expect((await app.fetch(new Request("http://local/app.js"))).status).toBe(404)
  })

  test("If-Modified-Since and suffix ranges", async () => {
    const app = new Hyper().use(staticFiles({ root }))
    const url = "http://local/sub/data.txt"
    const lastModified = (await app.fetch(new Request(url))).headers.get("last-modified")!
    const same = await app.fetch(
      new Request(url, { headers: { "if-modified-since": lastModified } }),
    )
    expect(same.status).toBe(304)
    const tail = await app.fetch(new Request(url, { headers: { range: "bytes=-4" } }))
    expect(tail.status).toBe(206)
    expect(await tail.text()).toBe("cdef")
  })

  test("requires a root", () => {
    expect(() => staticFiles({ root: "" })).toThrow(/root/)
  })

  test("refuses symlinks pointing outside root by default (including precompressed sidecars)", async () => {
    const outside = await mkdtemp(join(tmpdir(), "hyper-outside-"))
    const secret = join(outside, "secret.txt")
    const escapeLink = join(root, "escape.txt")
    const insideLink = join(root, "inside-link.txt")
    const precompBase = join(root, "note.txt")
    const precompGz = join(root, "note.txt.gz")
    try {
      await writeFile(secret, "TOP_SECRET_OUTSIDE_ROOT")
      await symlink(secret, escapeLink)
      await symlink(join(root, "sub", "data.txt"), insideLink)
      await writeFile(precompBase, "plain".repeat(100))
      await symlink(secret, precompGz)

      const locked = new Hyper().use(staticFiles({ root, precompressed: true }))
      const escaped = await locked.fetch(new Request("http://local/escape.txt"))
      expect(escaped.status).toBe(403)
      expect(await escaped.text()).not.toContain("TOP_SECRET")

      // Symlinks staying within root remain allowed.
      const inside = await locked.fetch(new Request("http://local/inside-link.txt"))
      expect(inside.status).toBe(200)
      expect(await inside.text()).toBe("0123456789abcdef")

      // Precompressed sidecar symlink outside root is ignored; plain file is served instead.
      const pre = await locked.fetch(
        new Request("http://local/note.txt", { headers: { "accept-encoding": "gzip" } }),
      )
      expect(pre.status).toBe(200)
      expect(pre.headers.get("content-encoding")).toBeNull()
      expect(await pre.text()).toBe("plain".repeat(100))

      // Explicit opt-in still allows following symlinks when intentionally configured.
      const optedIn = new Hyper().use(staticFiles({ root, followSymlinks: true }))
      expect((await optedIn.fetch(new Request("http://local/escape.txt"))).status).toBe(200)
    } finally {
      await rm(escapeLink, { force: true })
      await rm(insideLink, { force: true })
      await rm(precompBase, { force: true })
      await rm(precompGz, { force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })
})
