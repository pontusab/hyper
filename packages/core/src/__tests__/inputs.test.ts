/** Query lists, `invoke()` inputs, empty bodies, and the `onNotFound` hook. */
import { describe, expect, test } from "bun:test"
import { Hyper, type StandardSchemaV1, invoke as invokeApp, ok } from "../index.ts"

type Query = Record<string, unknown>

/** `tag` must be a list and `q` a string, like `v.array()` and `v.string()`. */
const schema = (delay = false): StandardSchemaV1<unknown, Query> => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => {
      const q = value as Query
      const issues: { message: string; path: string[] }[] = []
      if (q.tag !== undefined && !Array.isArray(q.tag)) {
        issues.push({ message: `not a list: ${String(q.tag)}`, path: ["tag"] })
      }
      if (q.q !== undefined && typeof q.q !== "string") {
        issues.push({ message: "not a string", path: ["q"] })
      }
      const result = issues.length > 0 ? { issues } : { value: q }
      return delay ? Promise.resolve(result) : result
    },
  },
})

describe("query lists", () => {
  for (const delay of [false, true]) {
    const app = new Hyper().get("/", { query: schema(delay) }, ({ query }) => query as object)

    for (const via of ["fetch", "listen"] as const) {
      test(`${delay ? "async" : "sync"} schema over ${via}`, async () => {
        const server = via === "listen" ? app.listen(0).server! : null
        const get = async (qs: string) => {
          const res = server
            ? await fetch(`http://localhost:${server.port}/?${qs}`)
            : await app.fetch(new Request(`http://x/?${qs}`))
          return [res.status, await res.json()] as const
        }
        try {
          expect(await get("tag=a&tag=b&tag=c")).toEqual([200, { tag: ["a", "b", "c"] }])
          expect(await get("tag=a")).toEqual([200, { tag: ["a"] }])
          expect(await get("tag=a%20b&tag=c%26&q=x+y")).toEqual([
            200,
            { tag: ["a b", "c&"], q: "x y" },
          ])
          expect(await get("q=a")).toEqual([200, { q: "a" }])
          // Which of the two is meant? Refuse instead of guessing.
          expect((await get("q=a&q=b"))[0]).toBe(400)
          expect((await get("tag=a&q=a&q=b"))[0]).toBe(400)
        } finally {
          await app.close()
        }
      })
    }
  }

  test("repeated prototype names stay plain data or are refused", async () => {
    const app = new Hyper().get("/", { query: schema() }, ({ query }) => query as object)
    for (const key of ["__proto__", "constructor", "toString", "%5F_proto__"]) {
      const res = await app.fetch(new Request(`http://x/?${key}=a&${key}=b`))
      expect(res.status).toBeLessThan(500)
      expect(({} as Query).a).toBeUndefined()
      expect(Object.prototype.toString.call({})).toBe("[object Object]")
    }
  })
})

describe("invoke()", () => {
  const app = new Hyper()
    .derive(() => ({ user: "derived", lang: "en" }))
    .get("/me", ({ ctx }) => ctx as unknown as object)
    .get("/search", { query: schema() }, ({ query }) => query as object)
    .post("/echo", async ({ req, body }) => ({
      type: req.headers.get("content-type"),
      body:
        body instanceof FormData
          ? Object.fromEntries(body)
          : body instanceof ArrayBuffer || body instanceof Uint8Array
            ? [...new Uint8Array(body as ArrayBuffer)]
            : body,
    }))
    .get("/nothing", () => ok(null))
    .build()
  const invoke = async (path: string, more: object = {}) =>
    (await invokeApp(app, { method: "GET", path, ...more })).data
  const echo = async (body: unknown, headers?: Record<string, string>) =>
    (await invokeApp(app, { method: "POST", path: "/echo", body, ...(headers && { headers }) }))
      .data as { type: string; body: unknown }

  test("ctx replaces derived values, for that call only", async () => {
    const ctx = { user: "ann" } as never
    expect(await invoke("/me", { ctx })).toEqual({ user: "ann", lang: "en" })
    expect(await invoke("/me")).toEqual({ user: "derived", lang: "en" })
  })

  test("ctx still goes through hooks and errors", async () => {
    const statuses: number[] = []
    const hooked = new Hyper()
      .use({ name: "h", request: { onResponse: ({ res }) => void statuses.push(res.status) } })
      .get("/", ({ ctx }) => (ctx as { n?: number }).n ?? 0)
      .build()
    await invokeApp(hooked, { method: "GET", path: "/", ctx: { n: 1 } as never })
    await invokeApp(hooked, { method: "GET", path: "/none", ctx: { n: 1 } as never })
    expect(statuses).toEqual([200, 404])
  })

  test("lists and dates in the query", async () => {
    const date = new Date(0)
    expect(await invoke("/search", { query: { tag: ["a", "b"], q: date, no: undefined } })).toEqual(
      { tag: ["a", "b"], q: date.toISOString() },
    )
  })

  test("bodies arrive as they were passed", async () => {
    const form = new FormData()
    form.set("name", "ann")
    const sent = await echo(form, { "content-type": "application/json" })
    expect(sent.type).toStartWith("multipart/form-data; boundary=")
    expect(sent.body).toEqual({ name: "ann" })
    expect((await echo(new URLSearchParams({ a: "1" }))).body).toEqual({ a: "1" })
    expect((await echo(new Uint8Array([1, 255]))).body).toEqual([1, 255])
    expect((await echo("hello")).body).toBe("hello")
    expect((await echo("hello", { "Content-Type": "text/plain" })).body).toBe("hello")
    expect((await echo('{"a":1}', { "content-type": "application/json" })).body).toEqual({ a: 1 })
  })

  test("an empty body is null, and isn't called JSON", async () => {
    expect(await invoke("/nothing")).toBeOneOf([null, ""])
    const res = await app.fetch(new Request("http://x/nothing"))
    expect(res.headers.get("content-type")).toBeNull()
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
  })
})

describe("onNotFound", () => {
  const app = new Hyper()
    .use({
      name: "fallback",
      request: {
        onNotFound: ({ req }) => {
          if (req.url.endsWith("/boom")) throw new Error("boom")
          return req.url.endsWith("/page") ? new Response("page") : undefined
        },
      },
    })
    .get("/users", () => "users")
    .post("/page", () => "posted")
    .post("/save", () => "saved")

  for (const via of ["fetch", "listen"] as const) {
    test(`runs only when no route answers, over ${via}`, async () => {
      const server = via === "listen" ? app.listen(0).server! : null
      const get = async (path: string, method = "GET") => {
        const res = server
          ? await fetch(`http://localhost:${server.port}${path}`, { method })
          : await app.fetch(new Request(`http://x${path}`, { method }))
        return `${res.status} ${res.ok ? await res.text() : ""}`
      }
      try {
        expect(await get("/users")).toBe("200 users")
        expect(await get("/page")).toBe("200 page")
        expect(await get("/page", "POST")).toBe("200 posted")
        expect(await get("/save")).toBe("405 ")
        expect(await get("/none")).toBe("404 ")
        expect(await get("/boom")).toBe("500 ")
      } finally {
        await app.close()
      }
    })
  }
})
