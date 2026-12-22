import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hyper } from "@hyper/core"
import { serveStatic, staticFiles } from "../index.ts"

let root = ""
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "hyper-spa-"))
  await Bun.write(join(root, "index.html"), "<h1>App</h1>")
  await Bun.write(join(root, "logo.svg"), "<svg/>")
  await Bun.write(join(root, ".env"), "SECRET=1")
})
afterAll(() => rm(root, { recursive: true, force: true }))

describe("routes next to staticFiles({ spa: true })", () => {
  const makeApp = () =>
    new Hyper()
      .use(staticFiles({ root, spa: true }))
      .get("/api/users", () => ["ann"])
      .get("/api/users/:id", ({ params }) => params.id!)
      .post("/login", () => "signed in")
      .get("/.well-known/openid-configuration", () => ({ issuer: "me" }))
      .get("/logo.svg", () => "route")

  for (const via of ["fetch", "listen"] as const) {
    test(`over ${via}`, async () => {
      const app = makeApp()
      const server = via === "listen" ? app.listen(0).server! : null
      const send = async (path: string, method = "GET") => {
        const res = server
          ? await fetch(`http://localhost:${server.port}${path}`, { method })
          : await app.fetch(new Request(`http://x${path}`, { method }))
        return `${res.status} ${await res.text()}`
      }
      try {
        expect(await send("/api/users")).toBe('200 ["ann"]')
        expect(await send("/api/users/7")).toBe("200 7")
        expect(await send("/.well-known/openid-configuration")).toBe('200 {"issuer":"me"}')
        // A page and the endpoint its form posts to can share a path.
        expect(await send("/login")).toBe("200 <h1>App</h1>")
        expect(await send("/login", "POST")).toBe("200 signed in")
        expect(await send("/")).toBe("200 <h1>App</h1>")
        expect(await send("/some/page")).toBe("200 <h1>App</h1>")
        expect(await send("/logo.svg")).toBe("200 <svg/>")
        expect(await send("/missing.js")).toStartWith("404 ")
        // Moving the refusals behind the routes mustn't open up what they protect.
        expect(await send("/.env")).toBe("403 Forbidden")
        expect(await send("/%2eenv")).toBe("403 Forbidden")
        expect(await send("/a/..%2f..%2fetc/passwd")).toBe("403 Forbidden")
        expect(await send("/a%00b")).toBe("400 Bad Request")
      } finally {
        await app.close()
      }
    })
  }

  test("a wildcard route keeps unknown API paths out of the fallback", async () => {
    const app = makeApp().get("/api/*", () => new Response("no such endpoint", { status: 404 }))
    const get = async (path: string) => (await app.fetch(new Request(`http://x${path}`))).text()
    expect(await get("/api/nope")).toBe("no such endpoint")
    expect(await get("/api/users")).toBe('["ann"]')
    expect(await get("/nope")).toBe("<h1>App</h1>")
  })

  test("serveStatic() alone still does all of it", async () => {
    const serve = serveStatic({ root, spa: true })
    const send = async (path: string) => (await serve(new Request(`http://x${path}`)))?.status
    expect(await send("/page")).toBe(200)
    expect(await send("/.env")).toBe(403)
    expect(await send("/missing.js")).toBeUndefined()
  })
})

describe("If-Range", () => {
  test("a changed file is sent whole, an unchanged one in part", async () => {
    const file = join(root, "movie.bin")
    await Bun.write(file, "AAAAAAAAAA")
    utimesSync(file, 1000, 1000)
    const serve = serveStatic({ root })
    const get = async (headers: Record<string, string> = {}) =>
      (await serve(new Request("http://x/movie.bin", { headers })))!
    const first = await get()
    const date = first.headers.get("last-modified")!
    const resume = (ifRange: string) => get({ range: "bytes=5-", "if-range": ifRange })

    const same = await resume(date)
    expect([same.status, await same.text()]).toEqual([206, "AAAAA"])
    // Weak ETags don't promise equal bytes, so RFC 9110 doesn't allow a 206 for them.
    expect((await resume(first.headers.get("etag")!)).status).toBe(200)

    await Bun.write(file, "BBBBBBBBBB")
    const changed = await resume(date)
    expect([changed.status, await changed.text()]).toEqual([200, "BBBBBBBBBB"])
    expect(changed.headers.get("content-range")).toBeNull()
  })
})
