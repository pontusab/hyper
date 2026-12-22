import { describe, expect, spyOn, test } from "bun:test"
import { Hyper, app, ok, route, setClientIp } from "@hyper/core"
import { authRateLimit, rateLimit } from "../index.ts"

describe("@hyper/rate-limit", () => {
  test("429s after limit is reached, with Retry-After", async () => {
    const r = route
      .get("/")
      .use(rateLimit({ window: "1m", limit: 2, key: () => "single" }))
      .handle(() => "ok")
    const a = app({ routes: [r] })
    const r1 = await a.fetch(new Request("http://local/"))
    expect(r1.status).toBe(200)
    expect(r1.headers.get("ratelimit-remaining")).toBe("1")
    const r2 = await a.fetch(new Request("http://local/"))
    expect(r2.status).toBe(200)
    const r3 = await a.fetch(new Request("http://local/"))
    expect(r3.status).toBe(429)
    expect(r3.headers.get("retry-after")).toBeTruthy()
  })
})

describe("@hyper/rate-limit :: authRateLimit", () => {
  test("auto-limits routes declaring meta.authEndpoint = true", async () => {
    const login = route
      .post("/auth/login")
      .meta({ authEndpoint: true })
      .handle(() => ({ ok: true }))
    const unprotected = route.post("/public").handle(() => ({ ok: true }))
    const a = app({
      routes: [login, unprotected],
      plugins: [authRateLimit({ limit: 2, window: "1m" })],
    })
    const hits = async (path: string) =>
      a.fetch(
        new Request(`http://local${path}`, {
          method: "POST",
          headers: { "x-forwarded-for": "1.1.1.1" },
        }),
      )

    expect((await hits("/auth/login")).status).toBe(200)
    expect((await hits("/auth/login")).status).toBe(200)
    const r3 = await hits("/auth/login")
    expect(r3.status).toBe(429)
    const body = (await r3.json()) as { error: { code: string; details: { retryAfter: number } } }
    expect(body.error.code).toBe("rate_limit_exceeded")
    expect(body.error.details.retryAfter).toBeGreaterThan(0)

    for (let i = 0; i < 5; i++) expect((await hits("/public")).status).toBe(200)
  })

  test("different routes share independent buckets", async () => {
    const login = route
      .post("/auth/login")
      .meta({ authEndpoint: true })
      .handle(() => ({ ok: true }))
    const reset = route
      .post("/auth/reset")
      .meta({ authEndpoint: true })
      .handle(() => ({ ok: true }))
    const a = app({
      routes: [login, reset],
      plugins: [authRateLimit({ limit: 1, window: "1m" })],
    })
    const call = async (p: string) =>
      a.fetch(
        new Request(`http://local${p}`, {
          method: "POST",
          headers: { "x-forwarded-for": "2.2.2.2" },
        }),
      )
    expect((await call("/auth/login")).status).toBe(200)
    expect((await call("/auth/reset")).status).toBe(200)
    expect((await call("/auth/login")).status).toBe(429)
  })
})

describe("@hyper/rate-limit keys", () => {
  const statuses = async (
    config: Parameters<typeof rateLimit>[0],
    requests: readonly { ip: string; xff?: string }[],
  ): Promise<number[]> => {
    const a = app({
      routes: [
        route
          .get("/")
          .use(rateLimit(config))
          .handle(() => "ok"),
      ],
    })
    const out: number[] = []
    for (const { ip, xff } of requests) {
      const req = new Request("http://local/", xff ? { headers: { "x-forwarded-for": xff } } : {})
      setClientIp(req, ip)
      out.push((await a.fetch(req)).status)
    }
    return out
  }
  const config = { window: "1m", limit: 1 } as const

  test("a new X-Forwarded-For doesn't buy a new budget", async () => {
    const ip = "203.0.113.1"
    expect(
      await statuses(config, [
        { ip, xff: "1.1.1.1" },
        { ip, xff: "2.2.2.2" },
      ]),
    ).toEqual([200, 429])
  })

  test("behind a proxy, only the entry it appended counts", async () => {
    const ip = "10.0.0.1"
    const requests = [
      { ip, xff: "spoof-1, 203.0.113.1" },
      { ip, xff: "spoof-2, 203.0.113.1" },
      { ip, xff: "203.0.113.2" },
    ]
    expect(await statuses({ ...config, trustedProxies: 1 }, requests)).toEqual([200, 429, 200])
  })

  test("IPv6 callers share a budget per /64", async () => {
    const requests = ["2001:db8::1", "2001:db8::ffff", "2001:db8:0:1::1"].map((ip) => ({ ip }))
    expect(await statuses(config, requests)).toEqual([200, 429, 200])
  })
})

describe("key(req, ctx)", () => {
  const status = async (a: Hyper, user: string, method = "GET") =>
    (await a.fetch(new Request("http://local/", { method, headers: { "x-user": user } }))).status

  test("rateLimit can count per signed-in user", async () => {
    const a = new Hyper()
      .use(({ ctx, req, next }) => {
        ;(ctx as { user?: unknown }).user = { sub: req.headers.get("x-user") }
        return next()
      })
      .use(
        rateLimit({
          window: "1m",
          limit: 1,
          key: (_req, ctx) => (ctx as unknown as { user: { sub: string } }).user.sub,
        }),
      )
      .get("/", () => ok({})) as unknown as Hyper
    expect(await status(a, "ann")).toBe(200)
    expect(await status(a, "bob")).toBe(200)
    expect(await status(a, "ann")).toBe(429)
  })

  test("authRateLimit sees derived values", async () => {
    const a = new Hyper()
      .derive(({ req }) => ({ tenant: req.headers.get("x-user") ?? "" }))
      .use(
        authRateLimit({
          limit: 1,
          key: (_req, ctx) => (ctx as unknown as { tenant: string }).tenant,
        }),
      )
      .post("/", { meta: { authEndpoint: true } }, () => ok({})) as unknown as Hyper
    expect(await status(a, "ann", "POST")).toBe(200)
    expect(await status(a, "bob", "POST")).toBe(200)
    expect(await status(a, "ann", "POST")).toBe(429)
  })
})

describe("windows and stores", () => {
  test("an invalid window fails at startup", () => {
    expect(() => rateLimit({ window: "soon", limit: 1 })).toThrow(/invalid duration/)
  })

  test("an async store works, and its errors aren't swallowed", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => {})
    const make = (take: () => Promise<{ allowed: boolean; remaining: number; resetMs: number }>) =>
      new Hyper()
        .use(rateLimit({ window: 1000, limit: 1, key: () => "k", store: { take } }))
        .get("/", () => ok({}))
    const send = (a: ReturnType<typeof make>) => a.fetch(new Request("http://local/"))
    const allowed = await send(make(async () => ({ allowed: true, remaining: 0, resetMs: 1500 })))
    expect(allowed.status).toBe(200)
    expect(allowed.headers.get("ratelimit-reset")).toBe("2")
    const denied = await send(make(async () => ({ allowed: false, remaining: 0, resetMs: 1500 })))
    expect(denied.status).toBe(429)
    const broken = await send(make(() => Promise.reject(new Error("store down"))))
    expect(broken.status).toBe(500)
    quiet.mockRestore()
  })
})
