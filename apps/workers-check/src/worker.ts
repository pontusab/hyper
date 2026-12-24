/** Uses each component that supports Cloudflare Workers once. `check.ts` runs it in workerd. */

import { DurableObject, env, waitUntil } from "cloudflare:workers"
import { createHmac } from "node:crypto"
import { apiKey } from "@hyper/api-key"
import { authJwt } from "@hyper/auth-jwt"
import { cache } from "@hyper/cache"
import { redisCache } from "@hyper/cache/redis"
import { sqliteCache } from "@hyper/cache/sqlite"
import { circuitBreaker } from "@hyper/circuit-breaker"
import { compress } from "@hyper/compress"
import { Hyper, defineEnv, ok, sse, useEnv } from "@hyper/core"
import { durableObjectSqlite, workers } from "@hyper/core/workers"
import { cors } from "@hyper/cors"
import { scheduled } from "@hyper/cron/workers"
import { csp } from "@hyper/csp"
import { etag } from "@hyper/etag"
import { health } from "@hyper/health"
import { idempotency } from "@hyper/idempotency"
import { redisIdempotency } from "@hyper/idempotency/redis"
import { sqliteIdempotency } from "@hyper/idempotency/sqlite"
import { log } from "@hyper/log"
import { mcpServer } from "@hyper/mcp"
import { generate } from "@hyper/openapi"
import { otel } from "@hyper/otel"
import { rateLimit } from "@hyper/rate-limit"
import { redisRateLimit } from "@hyper/rate-limit/redis"
import { sqliteRateLimit } from "@hyper/rate-limit/sqlite"
import { csrfGuard, session } from "@hyper/session"
import { redisSessions } from "@hyper/session/redis"
import { sqliteSessions } from "@hyper/session/sqlite"
import { timing } from "@hyper/timing"
import { webhook } from "@hyper/webhook"

const SECRET = "workers-check-secret-of-at-least-32-bytes"
const ORIGIN = "https://app.example.com"
const bindings = env as {
  readonly KV: {
    get(key: string): Promise<string | null>
    put(k: string, v: string): Promise<void>
  }
}

interface Check {
  readonly expected: unknown
  readonly run: () => unknown
}

const get = (app: Hyper, path = "/", headers: Record<string, string> = {}) =>
  workers(app).fetch(new Request(`https://x${path}`, { headers }))
const post = (app: Hyper, body: string, headers: Record<string, string>) =>
  workers(app).fetch(
    new Request("https://x/", {
      method: "POST",
      body,
      headers: { "content-type": "application/json", ...headers },
    }),
  )
const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ")

function jwt(): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const body = `${encode({ alg: "HS256" })}.${encode({ sub: "ann" })}`
  return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`
}

const checks: Record<string, Check> = {
  "cookies()": {
    expected: ["ann", "seen=yes; Path=/; HttpOnly; SameSite=Lax"],
    run: async () => {
      const app = new Hyper().get("/", ({ cookies }) => {
        cookies().set("seen", "yes", { httpOnly: true })
        return ok({ user: cookies().get("user") })
      })
      const res = await get(app, "/", { cookie: "user=ann" })
      return [((await res.json()) as { user: string }).user, res.headers.get("set-cookie")]
    },
  },
  "defineEnv() reads variables": {
    expected: { greeting: "hi" },
    run: async () => {
      const schema = {
        "~standard": {
          version: 1 as const,
          vendor: "check",
          validate: (value: unknown) => ({
            value: { greeting: (value as { GREETING: string }).GREETING },
          }),
        },
      }
      return (await get(new Hyper().use(defineEnv({ schema })).get("/", () => ok(useEnv())))).json()
    },
  },
  "KV binding": {
    expected: "stored",
    run: async () => {
      await bindings.KV.put("key", "stored")
      return (await get(new Hyper().get("/", () => bindings.KV.get("key")))).text()
    },
  },
  "waitUntil()": {
    expected: "finished",
    run: async () => {
      let state = "waiting"
      const app = new Hyper().get("/", () => {
        waitUntil(Promise.resolve().then(() => (state = "finished")))
        return "started"
      })
      await (await get(app)).text()
      return state
    },
  },
  "sse()": {
    expected: "data: 1\n\n",
    run: async () => {
      async function* events() {
        yield { data: "1" }
      }
      return (await get(new Hyper().get("/", () => sse(events())))).text()
    },
  },
  ".ws()": {
    expected: ['{"room":"a","got":"hi"}', "to the others", 403],
    run: async () => {
      const { fetch } = workers(
        new Hyper().ws("/:room", {
          open({ ws, params }) {
            ws.subscribe(params.room)
          },
          onMessage({ ws, params, message }) {
            ws.publish(params.room, "to the others")
            return { room: params.room, got: message }
          },
        }),
      )
      const connect = async (headers: Record<string, string> = {}) => {
        const res = await fetch(
          new Request("https://x/a", { headers: { upgrade: "websocket", ...headers } }),
        )
        const { webSocket } = res as unknown as { webSocket: WebSocket & { accept(): void } }
        webSocket?.accept()
        return { status: res.status, webSocket }
      }
      const received = (socket: WebSocket) =>
        new Promise((resolve) => socket.addEventListener("message", ({ data }) => resolve(data)))
      const [one, two] = [(await connect()).webSocket, (await connect()).webSocket]
      const messages = Promise.all([received(one), received(two)])
      one.send("hi")
      return [...(await messages), (await connect({ origin: "https://evil.example" })).status]
    },
  },
  cron: {
    expected: "ran",
    run: async () => {
      let state = "waiting"
      const run = () => void (state = "ran")
      await scheduled([{ name: "job", schedule: "0 9 * * MON", run }])({ cron: "0 9 * * MON" })
      return state
    },
  },
  "session and CSRF": {
    expected: ["ann", 403],
    run: async () => {
      const app = new Hyper()
        .use(session({ secret: SECRET }))
        .use(csrfGuard())
        .get("/login", ({ ctx }) => {
          ctx.session?.set("user", "ann")
          return "ok"
        })
        .get("/me", ({ ctx }) => ctx.session?.get<string>("user") ?? "nobody")
        .post("/", () => "changed")
      const cookie = cookiesOf(await get(app, "/login"))
      return [
        await (await get(app, "/me", { cookie })).text(),
        (await post(app, "{}", { cookie })).status,
      ]
    },
  },
  "Redis stores with your own client": {
    expected: [["session", "rate-limit", "cache", "idempotency"], { user: "ann" }],
    run: async () => {
      const data = new Map<string, string>()
      const client = {
        get: async (key: string) => data.get(key) ?? null,
        send: async (command: string, [key = "", value = ""]: string[]) =>
          command === "SET" ? void data.set(key, value) : null,
      }
      const sessions = redisSessions({ client })
      await sessions.set("id", { user: "ann" }, 1000)
      const stores = {
        session: sessions,
        "rate-limit": redisRateLimit({ client }),
        cache: redisCache({ client }),
        idempotency: redisIdempotency({ client }),
      }
      return [Object.keys(stores), await sessions.get("id")]
    },
  },
  "SQLite stores in a Durable Object": {
    expected: {
      session: [{ user: "ann" }, true, false],
      rateLimit: [true, false],
      cache: [1, 255],
      locks: [true, false, true],
    },
    run: async () => {
      const { STORES } = env as {
        STORES: { getByName(name: string): { fetch(url: string): Promise<Response> } }
      }
      return (await STORES.getByName("a").fetch("https://x/")).json()
    },
  },
  "auth-jwt": {
    expected: [200, 401],
    run: async () => {
      const app = new Hyper().use(authJwt({ secret: SECRET })).get("/", () => "ok")
      const token = jwt()
      return [
        (await get(app, "/", { authorization: `Bearer ${token}` })).status,
        (await get(app, "/", { authorization: `Bearer ${token.slice(0, -4)}AAAA` })).status,
      ]
    },
  },
  "api-key": {
    expected: [200, 401],
    run: async () => {
      const app = new Hyper().use(apiKey({ keys: ["key-1"] })).get("/", () => "ok")
      return [
        (await get(app, "/", { "x-api-key": "key-1" })).status,
        (await get(app, "/", { "x-api-key": "key-2" })).status,
      ]
    },
  },
  webhook: {
    expected: [200, 401],
    run: async () => {
      const app = new Hyper()
        .use(webhook({ path: "/", provider: "github", secret: SECRET }))
        .post("/", () => "ok")
      const signature = createHmac("sha256", SECRET).update("{}").digest("hex")
      return [
        (await post(app, "{}", { "x-hub-signature-256": `sha256=${signature}` })).status,
        (await post(app, "{}", { "x-hub-signature-256": "sha256=00" })).status,
      ]
    },
  },
  idempotency: {
    expected: ["1", "1", 422],
    run: async () => {
      let runs = 0
      const app = new Hyper().use(idempotency()).post("/", () => String(++runs))
      const headers = { "idempotency-key": "k", authorization: "Bearer ann" }
      return [
        await (await post(app, '{"a":1}', headers)).text(),
        await (await post(app, '{"a":1}', headers)).text(),
        (await post(app, '{"a":2}', headers)).status,
      ]
    },
  },
  cache: {
    expected: ["1", "1"],
    run: async () => {
      let runs = 0
      const app = new Hyper().use(cache({ maxAge: 60 })).get("/", () => String(++runs))
      return [await (await get(app)).text(), await (await get(app)).text()]
    },
  },
  etag: {
    expected: 304,
    run: async () => {
      const app = new Hyper().use(etag()).get("/", () => "body")
      const tag = (await get(app)).headers.get("etag") ?? ""
      return (await get(app, "/", { "if-none-match": tag })).status
    },
  },
  timing: {
    expected: true,
    run: async () =>
      (await get(new Hyper().use(timing()).get("/", () => "ok"))).headers.has("server-timing"),
  },
  health: {
    expected: [200, 503],
    run: async () => [
      (await get(new Hyper().use(health({ checks: { db: () => true } })), "/readyz")).status,
      (await get(new Hyper().use(health({ checks: { db: () => false } })), "/readyz")).status,
    ],
  },
  "cors and csp": {
    expected: [ORIGIN, true],
    run: async () => {
      const app = new Hyper()
        .use(cors({ origin: [ORIGIN] }))
        .use(csp())
        .get("/", () => "ok")
      const { headers } = await get(app, "/", { origin: ORIGIN })
      return [headers.get("access-control-allow-origin"), headers.has("content-security-policy")]
    },
  },
  "rate-limit": {
    expected: [200, 429],
    run: async () => {
      const app = new Hyper()
        .use(rateLimit({ limit: 1, window: "1m", trustedHeader: "cf-connecting-ip" }))
        .get("/", () => "ok")
      const headers = { "cf-connecting-ip": "203.0.113.7" }
      return [(await get(app, "/", headers)).status, (await get(app, "/", headers)).status]
    },
  },
  "compress, circuit-breaker, log and otel": {
    expected: [200, "gzip"],
    run: async () => {
      const app = new Hyper()
        .use(log({ drains: [] }))
        .use(otel())
        .use(compress())
        .use(circuitBreaker())
        .get("/", () => "x".repeat(3000))
      const res = await get(app, "/", { "accept-encoding": "gzip" })
      return [res.status, res.headers.get("content-encoding")]
    },
  },
  "openapi and mcp": {
    expected: [["/"], { ok: true }],
    run: async () => {
      const app = new Hyper().post("/", { meta: { mcp: { description: "Run" } } }, () => ({
        ok: true,
      }))
      const server = mcpServer(app.build())
      const [tool] = server.listTools()
      return [Object.keys(generate(app.build()).paths), await server.callTool(tool!.name, {})]
    },
  },
}

export class Stores extends DurableObject {
  async fetch(): Promise<Response> {
    const database = durableObjectSqlite(this.ctx.storage.sql)

    const sessions = sqliteSessions({ database })
    await sessions.set("id", { user: "ann" }, 1000)

    const limiter = sqliteRateLimit({ database })
    const allowed = async () => (await limiter.take("ann", 1, 1000)).allowed

    const cached = sqliteCache({ database })
    const body = new Uint8Array([1, 255])
    await cached.set("k", { status: 200, headers: {}, body, etag: "e", createdAt: 1 }, 1000)

    const locks = sqliteIdempotency({ database })
    const lock = (owner: string) => locks.lock?.("k", 1000, owner)
    const first = await lock("one")
    const second = await lock("two")
    await locks.unlock?.("k", "one")

    return Response.json({
      session: [
        await sessions.get("id"),
        await sessions.touch?.("id", 1000),
        await sessions.touch?.("other", 1000),
      ],
      rateLimit: [await allowed(), await allowed()],
      cache: [...((await cached.get("k"))?.body ?? [])],
      locks: [first, second, await lock("two")],
    })
  }
}

export default {
  async fetch(): Promise<Response> {
    const results: Record<string, { expected: unknown; actual: unknown }> = {}
    for (const [name, { expected, run }] of Object.entries(checks)) {
      const actual = await Promise.resolve()
        .then(run)
        .catch((error: unknown) => String(error))
      results[name] = { expected, actual }
    }
    return Response.json(results)
  },
}
