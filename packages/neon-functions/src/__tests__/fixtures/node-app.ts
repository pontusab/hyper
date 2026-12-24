/** Bundled and run with Node by `neon-functions.test.ts`, where `Bun` doesn't exist. Prints JSON results. */
import { Hyper, clientIp, file, ok, timingSafeEqualStr } from "@hyper/core"
import { etag } from "@hyper/etag"
import { idempotency } from "@hyper/idempotency"
import { rateLimit } from "@hyper/rate-limit"
import { session } from "@hyper/session"
import { timing } from "@hyper/timing"
import { upstashRateLimitStore } from "@hyper/upstash"
import { toNeon } from "../../index.ts"

const bunBefore = typeof Bun
const path = process.argv[2]!

let taken = 0
const limiter = {
  limit: async () => ({ success: ++taken <= 1, remaining: 0, reset: Date.now() + 1000 }),
}

const app = new Hyper()
  .get("/text", "OK")
  .get("/ip", ({ req }) => ok({ ip: clientIp(req) }))
  .get("/equal", () =>
    ok({ same: timingSafeEqualStr("a", "a"), other: timingSafeEqualStr("a", "b") }),
  )
  .get("/cookie", ({ cookies }) => {
    cookies().set("seen", "1", { httpOnly: true })
    return ok({ was: cookies().get("old") })
  })
  .get("/file", () => file(path))
  .get("/missing", () => file(`${path}.missing`))
  .use(
    "/etag",
    new Hyper().use(etag()).get("/x", () => ok({ v: 1 })),
  )
  .use(
    "/timing",
    new Hyper().use(timing()).get("/x", () => ok({ v: 1 })),
  )
  .use(
    "/idem",
    new Hyper().use(idempotency()).post("/x", () => ok({ n: Math.random() })),
  )
  .use(
    "/limit",
    new Hyper()
      .use(rateLimit({ limit: 1, window: "1m", store: upstashRateLimitStore(limiter) }))
      .get("/x", () => ok({})),
  )
  .use(
    "/session",
    new Hyper()
      .use(session({ secret: "0123456789abcdef0123456789abcdef" }))
      .get("/x", ({ ctx }) => {
        const n = Number(ctx.session?.get("n") ?? 0) + 1
        ctx.session?.set("n", n)
        return ok({ n })
      }),
  )

const fn = toNeon(app)
const call = async (url: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers)
  headers.set("x-forwarded-for", "203.0.113.7")
  const res = await fn.fetch(new Request(`https://api.test${url}`, { ...init, headers }))
  return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() }
}

const idem = { method: "POST", headers: { "idempotency-key": "key-0123456789" } }
const tagged = await call("/etag/x")
const first = await call("/session/x")
const cookie = first.headers["set-cookie"]?.split(";")[0] ?? ""

console.log(
  JSON.stringify({
    bunBefore,
    text: await call("/text"),
    ip: await call("/ip"),
    equal: await call("/equal"),
    cookie: await call("/cookie", { headers: { cookie: "old=yes" } }),
    file: await call("/file"),
    missing: await call("/missing"),
    etag: tagged,
    notModified: await call("/etag/x", { headers: { "if-none-match": tagged.headers.etag! } }),
    timing: await call("/timing/x"),
    idem: [await call("/idem/x", idem), await call("/idem/x", idem)],
    limit: [await call("/limit/x"), await call("/limit/x")],
    session: [first, await call("/session/x", { headers: { cookie } })],
    forged: await call("/session/x", { headers: { cookie: `${cookie}x` } }),
  }),
)
