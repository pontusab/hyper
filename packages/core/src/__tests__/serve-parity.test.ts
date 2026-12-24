/**
 * `.listen()` puts simple routes on Bun's router, while `app.fetch()` always uses Hyper's.
 * Tests use the second and production the first, so both must give the same answers.
 */
import { describe, expect, test } from "bun:test"
import { serve } from "../adapters/bun.ts"
import { DEFAULT_RESPONSE_HEADERS, Hyper, route } from "../index.ts"
import { shadowedPaths } from "../runtime/router.ts"

function rng(seed: number) {
  let a = seed
  return (n: number): number => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
  }
}

async function answers(app: Hyper, port: number, path: string, init: RequestInit) {
  const show = async (r: Response) =>
    `${r.status} ${init.method === "HEAD" ? "" : await r.text()} allow=${r.headers.get("allow")}`
  const url = `http://localhost:${port}${path}`
  return {
    fetch: await show(await app.fetch(new Request(url, init))),
    listen: await show(await fetch(url, init)),
  }
}

test("random routes and requests get the same answer both ways", async () => {
  const SEGMENTS = ["a", "b", ":x", ":x", ":n.json", "v:n", "a.json"]
  const PARTS = ["a", "b", "c", "a.json", "v1", "", "%61", "x%2Fy"]
  const VERBS = ["get", "post", "delete"] as const
  const METHODS = ["GET", "POST", "DELETE", "HEAD", "OPTIONS"]
  let matched = 0
  for (let seed = 1; seed <= 150; seed++) {
    const pick = rng(seed)
    const app = new Hyper()
    const routes = new Set<string>()
    for (let r = 0; r < 6; r++) {
      const segments = Array.from({ length: 1 + pick(3) }, (_, i) =>
        SEGMENTS[pick(SEGMENTS.length)]!.replace(/:(\w)/, `:$1${i}`),
      )
      if (pick(6) === 0) segments.push("*")
      const verb = VERBS[pick(VERBS.length)]!
      const path = `/${segments.join("/")}`
      const label = `${verb} ${path}`
      if (routes.has(label)) continue
      routes.add(label)
      app[verb](path, ({ params }) => `${label} ${JSON.stringify(params)}`)
    }
    const server = serve(app.build(), { port: 0 })
    try {
      for (let q = 0; q < 25; q++) {
        const parts = Array.from({ length: 1 + pick(3) }, () => PARTS[pick(PARTS.length)]!)
        // `fetch` collapses leading slashes before sending, so those can't be compared.
        if (parts[0] === "") parts[0] = "a"
        const path = `/${parts.join("/")}`
        const method = METHODS[pick(METHODS.length)]!
        const got = await answers(app, server.port!, path, { method })
        if (got.fetch.startsWith("200")) matched++
        expect({ seed, routes: [...routes], method, path, answer: got.listen }).toEqual({
          seed,
          routes: [...routes],
          method,
          path,
          answer: got.fetch,
        })
      }
    } finally {
      await server.stop(true)
    }
  }
  // Guards against a generator that only ever produces 404s.
  expect(matched).toBeGreaterThan(300)
}, 30_000)

test("the examples from the bug report", async () => {
  const app = new Hyper()
    .get("/files/:id", () => "by id")
    .get("/files/:name.json", () => "json file")
    .get("/users/me", () => "me")
    .delete("/users/:id", () => "deleted")
  const server = serve(app.build(), { port: 0 })
  try {
    const json = await answers(app, server.port!, "/files/a.json", {})
    expect(json.listen).toContain("json file")
    expect(json.fetch).toBe(json.listen)
    const del = await answers(app, server.port!, "/users/me", { method: "DELETE" })
    expect(del.listen).toContain("deleted")
    expect(del.fetch).toBe(del.listen)
  } finally {
    await server.stop(true)
  }
})

test("bodies are parsed by the same rules", async () => {
  const app = new Hyper().post("/echo", ({ body }) => ({
    kind: body instanceof ArrayBuffer ? "bytes" : typeof body,
    body: body instanceof ArrayBuffer ? null : body,
  }))
  const server = serve(app.build(), { port: 0 })
  const TYPES = [
    "application/json",
    "Application/JSON; charset=utf-8",
    "application/vnd.api+json",
    "application/problem+json; x=1",
    "text/json",
    "application/x-ndjson",
    "text/plain; x=json",
    "text/plain",
    "application/x-www-form-urlencoded",
    "application/octet-stream",
  ]
  const BODIES = ['{"a":1}', "{bad", '{"__proto__":{}}', '{"\\u005f_proto__":1}', ""]
  try {
    for (const type of TYPES) {
      for (const body of BODIES) {
        const init = { method: "POST", body, headers: { "content-type": type } }
        const got = await answers(app, server.port!, "/echo", init)
        expect({ type, body, answer: got.listen }).toEqual({ type, body, answer: got.fetch })
      }
    }
    const api = await answers(app, server.port!, "/echo", {
      method: "POST",
      body: '{"a":1}',
      headers: { "content-type": "application/vnd.api+json" },
    })
    expect(api.fetch).toContain('{"kind":"object","body":{"a":1}}')
  } finally {
    await server.stop(true)
  }
})

describe("shadowedPaths", () => {
  test("keeps routes on Bun's router unless a more specific one is hidden", () => {
    expect([...shadowedPaths(["/files/:id", "/files/:name.json"])]).toEqual(["/files/:id"])
    expect([...shadowedPaths(["/files/:id", "/images/:name.json", "/*"])]).toEqual([])
    expect([...shadowedPaths(["/a/:id", "/:x/b"])]).toEqual([])
    expect([...shadowedPaths(["/:x/:y", "/a/*"])]).toEqual(["/:x/:y"])
  })

  test("follows the chain when moving one route hides another", () => {
    // `/:a/:b` moves because of the pattern. `/x/:b` is more specific, so it can stay.
    expect([...shadowedPaths(["/:a/:b", "/x/:b", "/:a/:b.json"])]).toEqual(["/:a/:b"])
    expect([...shadowedPaths(["/a/:y/:z", "/:x/:y/:z", "/a/:y.json/:z"])].sort()).toEqual([
      "/:x/:y/:z",
      "/a/:y/:z",
    ])
  })
})

test("security headers match between app.fetch() and listen() across all route kinds", async () => {
  const staticRes = new Response("raw", { headers: { "x-custom": "1" } })
  const app = new Hyper()
    .get("/text", "hello")
    .use(route.get("/static").staticResponse(staticRes))
    .use(
      route
        .get("/static-override")
        .meta({ headers: { "x-frame-options": "SAMEORIGIN" } })
        .staticResponse(new Response("frame")),
    )
    .use(route.get("/json").staticJson({ ok: true }))
    .get("/sync", () => ({ mode: "sync" }))
    .get("/async", async () => ({ mode: "async" }))
    .get("/items/:id", ({ params }) => ({ id: params.id }))

  const server = serve(app.build(), { port: 0 })
  const keys = [...Object.keys(DEFAULT_RESPONSE_HEADERS), "x-custom"]
  const pickHeaders = (r: Response) => Object.fromEntries(keys.map((k) => [k, r.headers.get(k)]))

  try {
    for (const path of [
      "/text",
      "/static",
      "/static-override",
      "/json",
      "/sync",
      "/async",
      "/items/42",
      "/missing",
    ]) {
      const url = `http://localhost:${server.port}${path}`
      const viaFetch = await app.fetch(new Request(url))
      const viaListen = await fetch(url)
      expect(viaListen.status, path).toBe(viaFetch.status)
      expect(pickHeaders(viaListen), path).toEqual(pickHeaders(viaFetch))
    }
    // Building Bun's native route table must not mutate the caller's Response.
    expect(staticRes.headers.get("x-content-type-options")).toBeNull()
  } finally {
    await server.stop(true)
  }
})
