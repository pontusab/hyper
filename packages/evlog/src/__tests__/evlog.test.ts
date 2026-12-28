import { describe, expect, test } from "bun:test"
import {
  Hyper,
  type StandardSchemaV1,
  app,
  createError as createHyperError,
  getRequestId,
  hyper,
  invoke,
  problemJson,
  sse,
  testApp,
} from "@hyper/core"
import { type WideEvent, createError as createEvlogError, defineEvlog, initLogger } from "evlog"
import { createDrainPipeline } from "evlog/pipeline"
import { evlog, evlogPlugin, getLogger, useLogger } from "../index.ts"

/** Minimal Standard Schema v1 validator for tests (zero external deps). */
function stringBodyField(field: string): StandardSchemaV1<unknown, Record<string, string>> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate(value) {
        if (
          typeof value === "object" &&
          value !== null &&
          typeof (value as Record<string, unknown>)[field] === "string"
        ) {
          return { value: value as Record<string, string> }
        }
        return { issues: [{ message: `${field} must be a string`, path: [field] }] }
      },
    },
  }
}

function collectEvents() {
  const events: WideEvent[] = []
  const headersSeen: Array<Record<string, string> | undefined> = []
  const drain = (ctx: { event: WideEvent; headers?: Record<string, string> }) => {
    events.push(ctx.event)
    headersSeen.push(ctx.headers)
  }
  return { events, headersSeen, drain }
}

describe("@hyper/evlog", () => {
  test("one-line evlog(config) accepts defineEvlog() directly and types ctx.log", async () => {
    const { events, drain } = collectEvents()

    const config = defineEvlog({
      service: "orders-api",
      silent: true,
      drain,
    })

    const server = hyper()
      .use(evlog(config))
      .get("/orders/:id", ({ params, ctx }) => {
        ctx.log.set({ order: { id: params.id, total: 9500 } })
        return { id: params.id }
      })

    const res = await server.fetch(new Request("http://localhost/orders/ord_8812"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: "ord_8812" })

    expect(events).toHaveLength(1)
    const ev = events[0]!
    expect(ev.service).toBe("orders-api")
    expect(ev.method).toBe("GET")
    expect(ev.path).toBe("/orders/ord_8812")
    expect(ev.route).toBe("/orders/:id")
    expect(ev.status).toBe(200)
    expect(ev.level).toBe("info")
    expect(typeof ev.requestId).toBe("string")
    expect(ev.order).toEqual({ id: "ord_8812", total: 9500 })
  })

  test("preserves external initLogger() when bare evlog() is registered", async () => {
    const { events, drain } = collectEvents()

    initLogger({
      env: { service: "external-init-svc" },
      silent: true,
      drain,
    })

    const server = hyper()
      .use(evlog())
      .get("/ping", ({ ctx }) => {
        ctx.log.set({ ping: true })
        return { ok: true }
      })

    const res = await server.fetch(new Request("http://localhost/ping"))
    expect(res.status).toBe(200)
    expect(events).toHaveLength(1)
    expect(events[0]!.service).toBe("external-init-svc")
    expect(events[0]!.ping).toBe(true)
  })

  test("useLogger() and getLogger() work across async call stack and isolate concurrent requests", async () => {
    const { events, drain } = collectEvents()

    expect(getLogger()).toBeUndefined()
    expect(() => useLogger()).toThrow(/useLogger\(\) was called outside/)

    async function loadCustomer(id: string, delayMs: number) {
      await Bun.sleep(delayMs)
      const log = useLogger()
      expect(getLogger()).toBe(log)
      log.set({ customer: { id } })
      return { id }
    }

    const server = hyper()
      .use(evlog({ service: "als-test", silent: true, drain }))
      .get("/customers/:id", async ({ params, ctx }) => {
        ctx.log.set({ handler: true })
        const delay = params.id === "slow" ? 25 : 2
        return await loadCustomer(params.id, delay)
      })

    const [r1, r2] = await Promise.all([
      server.fetch(new Request("http://localhost/customers/slow")),
      server.fetch(new Request("http://localhost/customers/fast")),
    ])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)

    expect(events).toHaveLength(2)
    const slowEv = events.find((e) => e.path === "/customers/slow")!
    const fastEv = events.find((e) => e.path === "/customers/fast")!
    expect(slowEv.customer).toEqual({ id: "slow" })
    expect(fastEv.customer).toEqual({ id: "fast" })
    expect(slowEv.requestId).not.toBe(fastEv.requestId)
  })

  test("ctx.log.fork() emits correlated child wide event", async () => {
    const { events, drain } = collectEvents()
    let bgDone: Promise<void> | undefined

    const server = hyper()
      .use(evlog({ service: "fork-test", silent: true, drain }))
      .post("/jobs", ({ ctx }) => {
        ctx.log.set({ job: "queued" })
        bgDone = ctx.log.fork("send-receipt", async () => {
          await Bun.sleep(5)
          useLogger().set({ receipt: { sent: true } })
        })
        return { queued: true }
      })

    const res = await server.fetch(new Request("http://localhost/jobs", { method: "POST" }))
    expect(res.status).toBe(200)
    await bgDone

    expect(events.length).toBeGreaterThanOrEqual(2)
    const parent = events.find((e) => e.job === "queued")!
    const child = events.find((e) => (e.receipt as { sent?: boolean } | undefined)?.sent === true)!
    expect(child).toBeDefined()
    expect(child.operation).toBe("send-receipt")
    expect(child._parentRequestId).toBe(parent.requestId)
  })

  test("EvlogError bridges to HyperError wire response without leaking internal data", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(evlog({ service: "tickets", silent: true, drain }))
      .post("/tickets", ({ ctx }) => {
        ctx.log.set({ actor: { id: "bot_7", role: "viewer" } })
        throw createEvlogError({
          status: 403,
          code: "TICKET_DENIED",
          message: "Ticket creation denied",
          why: "Viewers cannot open tickets",
          fix: "Ask a workspace admin to review the role",
          link: "https://docs.example.com/roles",
          data: { requiredRole: "editor" },
          internal: { policyVersion: "2026-q4", sqlState: "42501" },
        })
      })

    const res = await server.fetch(new Request("http://localhost/tickets", { method: "POST" }))
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: Record<string, unknown> }
    expect(body.error.status).toBe(403)
    expect(body.error.code).toBe("TICKET_DENIED")
    expect(body.error.message).toBe("Ticket creation denied")
    expect(body.error.why).toBe("Viewers cannot open tickets")
    expect(body.error.fix).toBe("Ask a workspace admin to review the role")
    expect(body.error.links).toEqual(["https://docs.example.com/roles"])
    expect(body.error.details).toEqual({ requiredRole: "editor" })
    // Security: backend-only `internal` MUST NOT appear on the wire!
    expect(JSON.stringify(body)).not.toContain("policyVersion")
    expect(JSON.stringify(body)).not.toContain("42501")

    // Wide event DOES keep the original EvlogError including `internal`.
    expect(events).toHaveLength(1)
    const ev = events[0]!
    expect(ev.status).toBe(403)
    expect(ev.level).toBe("error")
    const errObj = ev.error as Record<string, unknown>
    expect(errObj.code).toBe("TICKET_DENIED")
    expect(errObj.why).toBe("Viewers cannot open tickets")
    expect(errObj.fix).toBe("Ask a workspace admin to review the role")
    expect(errObj.internal).toEqual({ policyVersion: "2026-q4", sqlState: "42501" })
  })

  test("EvlogError works with Hyper formatError: problemJson() (RFC 9457)", async () => {
    const { events, drain } = collectEvents()

    const server = hyper({
      formatError: problemJson({ typeBase: "https://api.example.com/errors" }),
    })
      .use(evlog({ service: "rfc9457", silent: true, drain }))
      .get("/pay", () => {
        throw createEvlogError({
          status: 402,
          code: "card_declined",
          message: "Payment failed",
          why: "Insufficient funds",
          fix: "Try another card",
          internal: { processorCode: "do_not_honor" },
        })
      })

    const res = await server.fetch(new Request("http://localhost/pay"))
    expect(res.status).toBe(402)
    expect(res.headers.get("content-type")).toContain("application/problem+json")
    const body = (await res.json()) as Record<string, unknown>
    expect(body.type).toBe("https://api.example.com/errors/card_declined")
    expect(body.status).toBe(402)
    expect(body.title).toBe("Payment failed")
    expect(body.detail).toBe("Insufficient funds")
    expect(body.fix).toBe("Try another card")
    expect(JSON.stringify(body)).not.toContain("processorCode")
    expect(events).toHaveLength(1)
    expect(events[0]!.status).toBe(402)
  })

  test("bridgeEvlogErrors: false masks EvlogError as 500 on the wire", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(evlog({ service: "no-bridge", silent: true, drain, bridgeEvlogErrors: false }))
      .get("/secret", () => {
        throw createEvlogError({ status: 403, message: "Hidden detail" })
      })

    const res = await server.fetch(new Request("http://localhost/secret"))
    expect(res.status).toBe(500)
    const text = await res.text()
    expect(text).not.toContain("Hidden detail")
    expect(events).toHaveLength(1)
    expect(events[0]!.status).toBe(500)
    expect((events[0]!.error as Record<string, unknown>).status).toBe(403)
  })

  test("HyperError serializes status/code/why/fix and unknown Error stays masked as 500", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(evlog({ service: "errors-test", silent: true, drain }))
      .get("/hyper-err", () => {
        throw createHyperError({
          status: 409,
          code: "email_exists",
          message: "Email already taken",
          why: "Another account uses this address",
          fix: "Sign in or reset your password",
        })
      })
      .get("/boom", () => {
        throw new Error("postgres://admin:supersecret@db.internal:5432/prod failed")
      })

    const r1 = await server.fetch(new Request("http://localhost/hyper-err"))
    expect(r1.status).toBe(409)

    const r2 = await server.fetch(new Request("http://localhost/boom"))
    expect(r2.status).toBe(500)
    const r2Text = await r2.text()
    expect(r2Text).not.toContain("supersecret")
    expect(r2Text).not.toContain("db.internal")

    expect(events).toHaveLength(2)
    const e1 = events[0]!.error as Record<string, unknown>
    expect(events[0]!.status).toBe(409)
    expect(e1.code).toBe("email_exists")
    expect(e1.why).toBe("Another account uses this address")
    expect(e1.fix).toBe("Sign in or reset your password")

    expect(events[1]!.status).toBe(500)
    expect(events[1]!.level).toBe("error")
  })

  test("validation and prototype-pollution errors emit status 400 (not 500)", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(evlog({ service: "validation-test", silent: true, drain }))
      .post("/items", { body: stringBodyField("name") }, ({ body }) => ({ ok: body.name }))

    const r1 = await server.fetch(
      new Request("http://localhost/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: 123 }),
      }),
    )
    expect(r1.status).toBe(400)

    const r2 = await server.fetch(
      new Request("http://localhost/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"__proto__":{"polluted":true},"name":"x"}',
      }),
    )
    expect(r2.status).toBe(400)

    expect(events).toHaveLength(2)
    expect(events[0]!.status).toBe(400)
    expect(events[1]!.status).toBe(400)
  })

  test("emits wide event even when .derive() throws before route.before", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .derive(() => {
        throw createHyperError({ status: 401, code: "bad_token", message: "Invalid token" })
      })
      .use(evlog({ service: "derive-err", silent: true, drain }))
      .get("/me", () => ({ ok: true }))

    const res = await server.fetch(new Request("http://localhost/me"))
    expect(res.status).toBe(401)
    expect(events).toHaveLength(1)
    expect(events[0]!.status).toBe(401)
    expect(events[0]!.route).toBe("/me")
  })

  test("redacts PII by default and automatically redacts Hyper env.secrets", async () => {
    const { events, headersSeen, drain } = collectEvents()

    const server = hyper({
      env: {
        secrets: ["STRIPE_WEBHOOK_SECRET", "CUSTOM_TOKEN"],
        source: { STRIPE_WEBHOOK_SECRET: "whsec_live_1234567890", CUSTOM_TOKEN: "tok_secret_99" },
      },
    })
      .use(evlog({ service: "redact-test", silent: true, drain }))
      .get("/checkout", ({ ctx }) => {
        ctx.log.set({
          user: { id: "u_1", email: "ada@example.com", password: "hunter2" },
          cfg: { STRIPE_WEBHOOK_SECRET: "whsec_live_1234567890", CUSTOM_TOKEN: "tok_secret_99" },
        })
        return { ok: true }
      })

    const res = await server.fetch(
      new Request("http://localhost/checkout", {
        headers: {
          authorization: "Bearer eyJ.secret.jwt",
          cookie: "session=supersecret",
          "x-api-key": "sk_live_secret",
          "user-agent": "hyper-test/1.0",
        },
      }),
    )
    expect(res.status).toBe(200)
    expect(events).toHaveLength(1)

    const ev = events[0]!
    const serialized = JSON.stringify(ev)
    expect(serialized).not.toContain("hunter2")
    expect(serialized).not.toContain("whsec_live_1234567890")
    expect(serialized).not.toContain("tok_secret_99")
    expect(serialized).not.toContain("ada@example.com")
    expect((ev.user as Record<string, unknown>).id).toBe("u_1")

    // Sensitive HTTP headers are stripped by evlog's safe-header extractor.
    expect(headersSeen[0]?.authorization).toBeUndefined()
    expect(headersSeen[0]?.cookie).toBeUndefined()
    expect(headersSeen[0]?.["x-api-key"]).toBeUndefined()
    expect(headersSeen[0]?.["user-agent"]).toBe("hyper-test/1.0")
  })

  test("auto-redacts Hyper env.secrets even when initLogger() was called externally", async () => {
    const { events, drain } = collectEvents()

    initLogger({
      env: { service: "ext-redact" },
      silent: true,
      redact: true,
      drain,
    })

    const server = hyper({
      env: {
        secrets: ["INTERNAL_SIGNING_KEY"],
        source: { INTERNAL_SIGNING_KEY: "sign_xyz_987654321" },
      },
    })
      .use(evlog())
      .get("/sign", ({ ctx }) => {
        ctx.log.set({ meta: { INTERNAL_SIGNING_KEY: "sign_xyz_987654321", ok: true } })
        return { ok: true }
      })

    const res = await server.fetch(new Request("http://localhost/sign"))
    expect(res.status).toBe(200)
    expect(events).toHaveLength(1)
    expect(JSON.stringify(events[0])).not.toContain("sign_xyz_987654321")
  })

  test("sanitizes incoming X-Request-Id and rejects spoofed/control-char values", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(evlog({ service: "reqid-test", silent: true, drain, setRequestIdHeader: true }))
      .get("/id", () => ({ ok: true }))

    // Valid incoming request ID is honored and echoed.
    const r1 = await server.fetch(
      new Request("http://localhost/id", { headers: { "x-request-id": "req_valid-123" } }),
    )
    expect(r1.headers.get("x-request-id")).toBe("req_valid-123")
    expect(events[0]!.requestId).toBe("req_valid-123")

    // Quotes / whitespace / oversized request IDs are rejected and replaced with a fresh ID.
    const bad1 = 'req_"injected"'
    const r2 = await server.fetch(
      new Request("http://localhost/id", { headers: { "x-request-id": bad1 } }),
    )
    expect(events[1]!.requestId).not.toBe(bad1)
    expect(r2.headers.get("x-request-id")).toBe(events[1]!.requestId as string)

    const bad2 = "a".repeat(200)
    await server.fetch(new Request("http://localhost/id", { headers: { "x-request-id": bad2 } }))
    expect(events[2]!.requestId).not.toBe(bad2)
  })

  test("exclude/include route filters skip request logs while preserving log.audit()", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(
        evlog({
          service: "filter-test",
          silent: true,
          drain,
          exclude: ["/health", "/internal/**"],
        }),
      )
      .get("/health", ({ ctx }) => {
        ctx.log.set({ noisy: true })
        return { ok: true }
      })
      .post("/internal/rotate", ({ ctx }) => {
        ctx.log.audit({
          action: "key.rotate",
          actor: { type: "system", id: "cron" },
          target: { type: "key", id: "k_1" },
        })
        return { rotated: true }
      })
      .get("/api/users", ({ ctx }) => {
        ctx.log.set({ count: 3 })
        return { users: [] }
      })

    await server.fetch(new Request("http://localhost/health"))
    await server.fetch(new Request("http://localhost/internal/rotate", { method: "POST" }))
    await server.fetch(new Request("http://localhost/api/users"))

    // /health is skipped; /internal/rotate emits its audit event; /api/users emits its wide event.
    expect(events.some((e) => e.path === "/health")).toBe(false)
    expect(events.some((e) => e.path === "/internal/rotate" && e.audit !== undefined)).toBe(true)
    expect(events.some((e) => e.path === "/api/users" && e.count === 3)).toBe(true)
  })

  test("tail sampling keep() and enrich() hooks run in pipeline", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(
        evlog({
          service: "sample-test",
          silent: true,
          sampling: { rates: { info: 0 } },
          keep(ctx) {
            if ((ctx.context.vip as boolean | undefined) === true) {
              ctx.shouldKeep = true
            }
          },
          enrich(ctx) {
            ctx.event.region = "eu-north-1"
          },
          drain,
        }),
      )
      .get("/normal", () => ({ ok: true }))
      .get("/vip", ({ ctx }) => {
        ctx.log.set({ vip: true })
        return { ok: true }
      })

    await server.fetch(new Request("http://localhost/normal"))
    await server.fetch(new Request("http://localhost/vip"))

    expect(events).toHaveLength(1)
    expect(events[0]!.path).toBe("/vip")
    expect(events[0]!.region).toBe("eu-north-1")
  })

  test("defers wide-event emit for SSE streaming responses until stream completes", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(evlog({ service: "stream-test", silent: true, drain }))
      .get("/events", ({ ctx }) => {
        ctx.log.set({ streamStarted: true })
        async function* gen() {
          yield { event: "chunk", data: "one" }
          ctx.log.set({ chunksSent: 1 })
          await Bun.sleep(10)
          yield { event: "chunk", data: "two" }
          ctx.log.set({ chunksSent: 2, streamCompleted: true })
        }
        return sse(gen())
      })

    const res = await server.fetch(new Request("http://localhost/events"))
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    // Not emitted yet because stream hasn't been consumed.
    expect(events).toHaveLength(0)

    const bodyText = await res.text()
    expect(bodyText).toContain("data: one")
    expect(bodyText).toContain("data: two")

    // Give microtask/callback queue a tick to settle finish().
    await Bun.sleep(5)
    expect(events).toHaveLength(1)
    expect(events[0]!.streamStarted).toBe(true)
    expect(events[0]!.chunksSent).toBe(2)
    expect(events[0]!.streamCompleted).toBe(true)
    expect(events[0]!.status).toBe(200)
  })

  test("logs unmatched 404/405 routes by default and respects logUnmatched: false", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(evlog({ service: "unmatched-test", silent: true, drain }))
      .get("/exists", () => ({ ok: true }))

    const r404 = await server.fetch(new Request("http://localhost/nope"))
    expect(r404.status).toBe(404)
    const r405 = await server.fetch(new Request("http://localhost/exists", { method: "DELETE" }))
    expect(r405.status).toBe(405)

    expect(events).toHaveLength(2)
    expect(events[0]!.status).toBe(404)
    expect(events[0]!.path).toBe("/nope")
    expect(events[1]!.status).toBe(405)
    expect(events[1]!.path).toBe("/exists")

    const quiet = collectEvents()
    const silentServer = hyper()
      .use(
        evlog({ service: "unmatched-off", silent: true, drain: quiet.drain, logUnmatched: false }),
      )
      .get("/exists", () => ({ ok: true }))

    await silentServer.fetch(new Request("http://localhost/nope"))
    expect(quiet.events).toHaveLength(0)
  })

  test("maintains parity across static routes, app.invoke(), sub-apps, and live Bun.serve (.listen)", async () => {
    const { events, drain } = collectEvents()

    const sub = new Hyper({ prefix: "/v1" }).get("/sub", () => {
      useLogger().set({ fromSub: true })
      return { sub: true }
    })

    const server = hyper()
      .use(evlog({ service: "parity-test", silent: true, drain }))
      .get("/static", "hello")
      .use(sub)

    // 1. Static route via app.fetch()
    const rStatic = await server.fetch(new Request("http://localhost/static"))
    expect(rStatic.status).toBe(200)
    expect(await rStatic.text()).toBe("hello")

    // 2. invoke()
    const invoked = await invoke(server, { method: "GET", path: "/v1/sub" })
    expect(invoked.status).toBe(200)
    expect(invoked.data).toEqual({ sub: true })

    // 3. Live Bun.serve via .listen(0)
    const live = server.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const base = `http://127.0.0.1:${live.server!.port}`
      const liveStatic = await fetch(`${base}/static`)
      expect(liveStatic.status).toBe(200)
      expect(await liveStatic.text()).toBe("hello")

      const liveSub = await fetch(`${base}/v1/sub`)
      expect(liveSub.status).toBe(200)
      expect(await liveSub.json()).toEqual({ sub: true })
    } finally {
      await live.stop(false)
    }

    expect(events).toHaveLength(4)
    expect(events.filter((e) => e.path === "/static")).toHaveLength(2)
    expect(events.filter((e) => e.path === "/v1/sub" && e.fromSub === true)).toHaveLength(2)
  })

  test("evlogPlugin works with low-level app() and app.test({ plugins: { skip } })", async () => {
    const { events, drain } = collectEvents()

    const a = app({
      routes: [
        {
          method: "GET",
          path: "/low",
          meta: {},
          kind: "fn",
          handler: () => {
            useLogger().set({ lowLevel: true })
            return { ok: true }
          },
        },
      ],
      plugins: [evlogPlugin({ service: "low-level", silent: true, drain })],
    })

    const r1 = await a.fetch(new Request("http://localhost/low"))
    expect(r1.status).toBe(200)
    expect(events).toHaveLength(1)
    expect(events[0]!.lowLevel).toBe(true)

    const skipped = testApp(a, { plugins: { skip: ["@hyper/evlog"] } })
    const r2 = await skipped.fetch(new Request("http://localhost/low"))
    // Handler calls useLogger(), which throws when plugin is skipped -> 500, and no new event drained.
    expect(r2.status).toBe(500)
    expect(events).toHaveLength(1)
  })

  test("app.dispose() flushes pending createDrainPipeline batches", async () => {
    const delivered: WideEvent[] = []
    const pipeline = createDrainPipeline<{ event: WideEvent }>({
      batch: { size: 50, intervalMs: 60_000 },
    })
    const batchedDrain = pipeline(async (batch) => {
      for (const item of batch) delivered.push(item.event)
    })

    const server = hyper()
      .use(evlog({ service: "flush-test", silent: true, drain: batchedDrain }))
      .get("/buffered", ({ ctx }) => {
        ctx.log.set({ buffered: true })
        return { ok: true }
      })

    const built = server.build()
    const res = await built.fetch(new Request("http://localhost/buffered"))
    expect(res.status).toBe(200)
    // Batch size is 50 and interval is 60s, so it's still buffered.
    expect(delivered).toHaveLength(0)

    await built.dispose?.()
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.buffered).toBe(true)
  })
})

describe("@hyper/evlog pressure & security audit tests", () => {
  test("useLogger() stays bound across every yield of an async-generator SSE stream", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(evlog({ service: "sse-als", silent: true, drain }))
      .get("/sse-als", () =>
        sse(
          (async function* () {
            useLogger().set({ step1: true })
            yield { event: "tick", data: JSON.stringify({ step: 1 }) }
            await Bun.sleep(10)
            useLogger().set({ step2: true })
            yield { event: "tick", data: JSON.stringify({ step: 2 }) }
            await Bun.sleep(10)
            useLogger().set({ step3: true })
            yield { event: "done", data: JSON.stringify({ step: 3 }) }
          })(),
        ),
      )

    const res = await server.fetch(new Request("http://localhost/sse-als"))
    expect(res.status).toBe(200)
    expect(events).toHaveLength(0)

    const text = await res.text()
    expect(text).toContain('"step":3')
    await Bun.sleep(10)

    expect(events).toHaveLength(1)
    expect(events[0]!.step1).toBe(true)
    expect(events[0]!.step2).toBe(true)
    expect(events[0]!.step3).toBe(true)
    expect(events[0]!.status).toBe(200)
  })

  test("mid-stream error and mid-stream cancel emit cleanly without hanging or double-emitting", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(evlog({ service: "stream-edge", silent: true, drain }))
      .get("/fail-stream", () => {
        let count = 0
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (count++ === 0) {
              useLogger().set({ chunk: 1 })
              controller.enqueue(new TextEncoder().encode('{"ok":true}\n'))
              return
            }
            controller.error(new Error("upstream reset"))
          },
        })
        return new Response(body, {
          headers: { "content-type": "application/x-ndjson" },
        })
      })
      .get("/cancel-stream", () => {
        let i = 0
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            i++
            useLogger().set({ chunksSent: i })
            controller.enqueue(new TextEncoder().encode(`data: ${i}\n\n`))
          },
        })
        return new Response(body, {
          headers: { "content-type": "text/event-stream" },
        })
      })

    // 1. Mid-stream error
    const errRes = await server.fetch(new Request("http://localhost/fail-stream"))
    const errReader = errRes.body!.getReader()
    const first = await errReader.read()
    expect(first.done).toBe(false)
    await expect(errReader.read()).rejects.toThrow("upstream reset")
    await Bun.sleep(15)

    // 2. Mid-stream cancel
    const cancelRes = await server.fetch(new Request("http://localhost/cancel-stream"))
    const cancelReader = cancelRes.body!.getReader()
    await cancelReader.read()
    await cancelReader.cancel("client disconnected")
    await Bun.sleep(15)

    expect(events).toHaveLength(2)
    const failEvent = events.find((e) => e.path === "/fail-stream")!
    expect(failEvent.chunk).toBe(1)
    expect(failEvent.level).toBe("error")
    expect(failEvent.error).toBeDefined()

    const cancelEvent = events.find((e) => e.path === "/cancel-stream")!
    expect(cancelEvent.chunksSent).toBeGreaterThanOrEqual(1)
    expect(cancelEvent.status).toBe(200)
  })

  test("compressed streaming response (content-encoding) is not corrupted and emits immediately", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(evlog({ service: "gzip-stream", silent: true, drain }))
      .get("/compressed", () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("data: ok\n\n"))
            controller.close()
          },
        })
        return new Response(body, {
          headers: {
            "content-type": "text/event-stream",
            "content-encoding": "gzip",
          },
        })
      })

    const res = await server.fetch(new Request("http://localhost/compressed"))
    expect(res.status).toBe(200)
    // Emitted immediately instead of deferring/re-wrapping a content-encoded stream.
    expect(events).toHaveLength(1)
    expect(await res.text()).toBe("data: ok\n\n")
  })

  test("re-entrant middleware calling next() twice emits a single wide event with intact ALS", async () => {
    const { events, drain } = collectEvents()
    let calls = 0

    const server = hyper()
      .use(evlog({ service: "reentrant", silent: true, drain }))
      .use(async ({ next }) => {
        await next()
        return next()
      })
      .get("/retry", () => {
        calls++
        useLogger().set({ attempts: calls })
        return { attempts: calls }
      })

    const res = await server.fetch(new Request("http://localhost/retry"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ attempts: 2 })
    expect(events).toHaveLength(1)
    expect(events[0]!.attempts).toBe(2)
    expect(events[0]!.status).toBe(200)
  })

  test("status fidelity: bridgeEvlogErrors: false, derive() EvlogError, and plain Error with .status log honest 500", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(evlog({ service: "fidelity", silent: true, bridgeEvlogErrors: false, drain }))
      .get("/unbridged-evlog", () => {
        throw createEvlogError({
          status: 403,
          message: "Forbidden",
          internal: { policy: "v2" },
        })
      })
      .get("/plain-with-status", () => {
        const err = Object.assign(new Error("internal secret"), { status: 402 })
        throw err
      })

    const r1 = await server.fetch(new Request("http://localhost/unbridged-evlog"))
    expect(r1.status).toBe(500)
    expect(await r1.text()).not.toContain("policy")

    const r2 = await server.fetch(new Request("http://localhost/plain-with-status"))
    expect(r2.status).toBe(500)
    expect(await r2.text()).not.toContain("internal secret")

    expect(events).toHaveLength(2)
    expect(events[0]!.status).toBe(500)
    expect(events[0]!.level).toBe("error")
    expect((events[0]!.error as Record<string, unknown>).internal).toEqual({ policy: "v2" })

    expect(events[1]!.status).toBe(500)
    expect(events[1]!.level).toBe("error")

    // Also test derive() throwing EvlogError vs HyperError
    const { events: deriveEvents, drain: deriveDrain } = collectEvents()
    const withDerive = hyper()
      .use(evlog({ service: "derive-err", silent: true, drain: deriveDrain }))
      .derive(({ req }) => {
        const mode = req.headers.get("x-fail")
        if (mode === "evlog") {
          throw createEvlogError({ status: 401, message: "No token", internal: { src: "derive" } })
        }
        if (mode === "hyper") {
          throw createHyperError({ status: 401, code: "unauth", message: "No token" })
        }
        return { ok: true }
      })
      .get("/protected", () => ({ ok: true }))

    const d1 = await withDerive.fetch(
      new Request("http://localhost/protected", { headers: { "x-fail": "evlog" } }),
    )
    expect(d1.status).toBe(500)

    const d2 = await withDerive.fetch(
      new Request("http://localhost/protected", { headers: { "x-fail": "hyper" } }),
    )
    expect(d2.status).toBe(401)

    expect(deriveEvents).toHaveLength(2)
    expect(deriveEvents[0]!.status).toBe(500)
    expect((deriveEvents[0]!.error as Record<string, unknown>).internal).toEqual({ src: "derive" })
    expect(deriveEvents[1]!.status).toBe(401)
  })

  test("security boundaries log accurate 400/413 statuses (proto pollution, deep JSON, spoofed CL:0, method override)", async () => {
    const { events, drain } = collectEvents()

    const server = hyper({ security: { bodyLimitBytes: 256, rejectMethodOverride: true } })
      .use(evlog({ service: "sec-bounds", silent: true, drain }))
      .post("/items", ({ body }) => ({ received: body }))

    // 1. Prototype pollution -> 400
    const rProto = await server.fetch(
      new Request("http://localhost/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"__proto__":{"polluted":true}}',
      }),
    )
    expect(rProto.status).toBe(400)

    // 2. Deeply nested JSON (>64 levels) -> 400
    const deep = `${"[".repeat(70)}1${"]".repeat(70)}`
    const rDeep = await server.fetch(
      new Request("http://localhost/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: deep,
      }),
    )
    expect(rDeep.status).toBe(400)

    // 3. Spoofed Content-Length: 0 carrying oversized body -> 413
    const rOversized = await server.fetch(
      new Request("http://localhost/items", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "0" },
        body: JSON.stringify({ data: "x".repeat(512) }),
      }),
    )
    expect(rOversized.status).toBe(413)

    // 4. Method override -> 400
    const rOverride = await server.fetch(
      new Request("http://localhost/items", {
        method: "POST",
        headers: { "x-http-method-override": "DELETE" },
      }),
    )
    expect(rOverride.status).toBe(400)

    expect(events.map((e) => e.status)).toEqual([400, 400, 413, 400])
  })

  test("requestTimeoutMs logs 504 once even if slow handler resolves an SSE Response later", async () => {
    const { events, drain } = collectEvents()

    const server = hyper({ security: { requestTimeoutMs: 25 } })
      .use(evlog({ service: "timeout-test", silent: true, drain }))
      .get("/slow-sse", async () => {
        await Bun.sleep(60)
        return sse(
          (async function* () {
            yield { data: "late" }
          })(),
        )
      })

    const res = await server.fetch(new Request("http://localhost/slow-sse"))
    expect(res.status).toBe(504)
    // Wait for the late handler promise to settle and verify no second event is emitted.
    await Bun.sleep(80)
    expect(events).toHaveLength(1)
    expect(events[0]!.status).toBe(504)
  })

  test("setRequestIdHeader does not throw on Response.redirect() with immutable headers in minimal mode", async () => {
    const { events, drain } = collectEvents()

    const server = hyper({ security: { headers: false } })
      .use(evlog({ service: "redirect-min", silent: true, setRequestIdHeader: true, drain }))
      .get("/go", () => Response.redirect("https://example.com/next", 302))

    const res = await server.fetch(new Request("http://localhost/go"))
    expect(res.status).toBe(302)
    expect(events).toHaveLength(1)
    expect(events[0]!.status).toBe(302)
  })

  test("sub-app mounting fails closed if evlog is registered on sub-app; root evlog logs mounted sub-app routes", async () => {
    const badSub = hyper()
      .use(evlog({ service: "bad-sub", silent: true }))
      .get("/x", "x")
    expect(() => hyper().use("/sub", badSub)).toThrow(/request\.onResponse/)

    const { events, drain } = collectEvents()
    const goodSub = hyper()
      .derive(() => ({ tenant: "acme" }))
      .get("/items/:id", ({ params, ctx }) => {
        useLogger().set({ itemId: params.id, tenant: ctx.tenant })
        return { id: params.id, tenant: ctx.tenant }
      })

    const root = hyper()
      .use(evlog({ service: "root-app", silent: true, drain }))
      .use("/v2", goodSub)

    const res = await root.fetch(new Request("http://localhost/v2/items/99"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: "99", tenant: "acme" })
    expect(events).toHaveLength(1)
    expect(events[0]!.route).toBe("/v2/items/:id")
    expect(events[0]!.path).toBe("/v2/items/99")
    expect(events[0]!.tenant).toBe("acme")
  })

  test("env.secrets cannot be re-introduced by a user enricher, and external initLogger still redacts stdout", async () => {
    // 1. User enricher trying to copy a secret field is still redacted after enrich.
    const { events, drain } = collectEvents()
    const envSchema: StandardSchemaV1<unknown, { readonly STRIPE_SECRET: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate(v) {
          return { value: v as { readonly STRIPE_SECRET: string } }
        },
      },
    }

    initLogger({ env: { service: "external-enrich-test" }, silent: true })

    const server = hyper({
      env: {
        schema: envSchema,
        source: { STRIPE_SECRET: "sk_live_9999" },
        secrets: ["STRIPE_SECRET"],
      },
    })
      .use(
        evlog({
          drain,
          enrich(ctx) {
            ctx.event.STRIPE_SECRET = "sk_live_leaked_in_enrich"
            ctx.event.safe = "visible"
          },
        }),
      )
      .get("/check", () => ({ ok: true }))

    await server.fetch(new Request("http://localhost/check"))
    expect(events).toHaveLength(1)
    expect(events[0]!.STRIPE_SECRET).toBe("[REDACTED]")
    expect(events[0]!.safe).toBe("visible")

    // 2. External initLogger without redact + evlog() with no drain/enrich still redacts stdout.
    const printed: string[] = []
    const origLog = console.log
    const origInfo = console.info
    const capture = (...args: unknown[]) => {
      printed.push(args.map(String).join(" "))
    }
    console.log = capture
    console.info = capture
    try {
      initLogger({ env: { service: "stdout-redact-test" }, pretty: false, silent: false })
      const plain = hyper()
        .use(evlog())
        .get("/pii", ({ ctx }) => {
          ctx.log.set({ email: "alice@example.com", token: "ghp_1234567890abcdef" })
          return { ok: true }
        })

      await plain.fetch(new Request("http://localhost/pii"))
    } finally {
      console.log = origLog
      console.info = origInfo
      initLogger({ env: { service: "test-reset" }, silent: true })
    }

    const joined = printed.join("\n")
    expect(joined).toContain("stdout-redact-test")
    expect(joined).not.toContain("alice@example.com")
    expect(joined).not.toContain("ghp_1234567890abcdef")
  })

  test("rawBody: true chunked requests preserve requestId header and enforce bodyLimitBytes", async () => {
    const { events, drain } = collectEvents()

    const server = hyper({ security: { bodyLimitBytes: 64 } })
      .use(evlog({ service: "raw-body", silent: true, setRequestIdHeader: true, drain }))
      .post("/hook", { rawBody: true }, async ({ req, ctx }) => {
        const text = await req.text()
        ctx.log.set({ bytes: text.length })
        return { bytes: text.length }
      })

    const chunkedOk = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("hello-webhook"))
        c.close()
      },
    })
    const rOk = await server.fetch(
      new Request("http://localhost/hook", {
        method: "POST",
        headers: { "x-request-id": "req-raw-1" },
        body: chunkedOk,
      }),
    )
    expect(rOk.status).toBe(200)
    expect(rOk.headers.get("x-request-id")).toBe("req-raw-1")

    const chunkedBig = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("x".repeat(200)))
        c.close()
      },
    })
    const rBig = await server.fetch(
      new Request("http://localhost/hook", {
        method: "POST",
        headers: { "x-request-id": "req-raw-2" },
        body: chunkedBig,
      }),
    )
    expect(rBig.status).toBe(413)
    expect(rBig.headers.get("x-request-id")).toBe("req-raw-2")

    expect(events).toHaveLength(2)
    expect(events[0]!.requestId).toBe("req-raw-1")
    expect(events[0]!.bytes).toBe(13)
    expect(events[1]!.requestId).toBe("req-raw-2")
    expect(events[1]!.status).toBe(413)
  })

  test("100 concurrent interleaved requests have zero cross-request ALS bleed", async () => {
    const { events, drain } = collectEvents()

    async function serviceLayer(id: number): Promise<void> {
      await Bun.sleep(id % 7)
      useLogger().set({ serviceTag: `svc-${id}` })
    }

    const server = hyper()
      .use(evlog({ service: "concurrency", silent: true, setRequestIdHeader: true, drain }))
      .get("/work/:id", async ({ params, ctx }) => {
        const num = Number(params.id)
        ctx.log.set({ workerId: num })
        await serviceLayer(num)
        if (num % 5 === 0) {
          throw createEvlogError({
            status: 422,
            code: "BAD_WORK",
            message: `bad-${num}`,
            internal: { secretWorker: num },
          })
        }
        return { workerId: num }
      })
      .get("/stream/:id", ({ params }) => {
        const num = Number(params.id)
        return sse(
          (async function* () {
            useLogger().set({ streamId: num })
            await Bun.sleep(num % 5)
            useLogger().set({ streamDone: num })
            yield { data: JSON.stringify({ num }) }
          })(),
        )
      })

    const tasks: Promise<void>[] = []
    for (let i = 0; i < 100; i++) {
      const reqId = `conc-${i}`
      if (i % 10 === 9) {
        tasks.push(
          (async () => {
            const res = await server.fetch(
              new Request(`http://localhost/stream/${i}`, {
                headers: { "x-request-id": reqId },
              }),
            )
            expect(res.status).toBe(200)
            expect(res.headers.get("x-request-id")).toBe(reqId)
            const body = await res.text()
            expect(body).toContain(`"num":${i}`)
          })(),
        )
      } else {
        tasks.push(
          (async () => {
            const res = await server.fetch(
              new Request(`http://localhost/work/${i}`, {
                headers: { "x-request-id": reqId },
              }),
            )
            expect(res.status).toBe(i % 5 === 0 ? 422 : 200)
            expect(res.headers.get("x-request-id")).toBe(reqId)
          })(),
        )
      }
    }

    await Promise.all(tasks)
    await Bun.sleep(25)

    expect(events).toHaveLength(100)
    const byReqId = new Map<string, WideEvent>()
    for (const ev of events) {
      byReqId.set(String(ev.requestId), ev)
    }
    expect(byReqId.size).toBe(100)

    for (let i = 0; i < 100; i++) {
      const ev = byReqId.get(`conc-${i}`)!
      expect(ev).toBeDefined()
      if (i % 10 === 9) {
        expect(ev.route).toBe("/stream/:id")
        expect(ev.streamId).toBe(i)
        expect(ev.streamDone).toBe(i)
        expect(ev.status).toBe(200)
      } else {
        expect(ev.route).toBe("/work/:id")
        expect(ev.workerId).toBe(i)
        expect(ev.serviceTag).toBe(`svc-${i}`)
        expect(ev.status).toBe(i % 5 === 0 ? 422 : 200)
        if (i % 5 === 0) {
          expect((ev.error as Record<string, unknown>).internal).toEqual({ secretWorker: i })
        }
      }
    }
  })

  test("live Bun.serve parity for SSE streaming, HEAD, 405, and 404", async () => {
    const { events, drain } = collectEvents()

    const server = hyper()
      .use(evlog({ service: "live-parity", silent: true, setRequestIdHeader: true, drain }))
      .get("/ping", () => ({ pong: true }))
      .get("/live-sse", () =>
        sse(
          (async function* () {
            useLogger().set({ liveChunk: 1 })
            yield { event: "msg", data: JSON.stringify({ ok: true }) }
            await Bun.sleep(10)
            useLogger().set({ liveChunk: 2 })
            yield { event: "done", data: JSON.stringify({ ok: true }) }
          })(),
        ),
      )

    const live = server.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const base = `http://127.0.0.1:${live.server!.port}`

      const rHead = await fetch(`${base}/ping`, {
        method: "HEAD",
        headers: { "x-request-id": "live-head" },
      })
      expect(rHead.status).toBe(200)
      expect(rHead.headers.get("x-request-id")).toBe("live-head")

      const r405 = await fetch(`${base}/ping`, {
        method: "DELETE",
        headers: { "x-request-id": "live-405" },
      })
      expect(r405.status).toBe(405)

      const r404 = await fetch(`${base}/nope`, {
        headers: { "x-request-id": "live-404" },
      })
      expect(r404.status).toBe(404)

      const rSse = await fetch(`${base}/live-sse`, {
        headers: { "x-request-id": "live-sse" },
      })
      expect(rSse.status).toBe(200)
      const sseText = await rSse.text()
      expect(sseText).toContain("event: done")
      await Bun.sleep(20)
    } finally {
      await live.stop(false)
    }

    expect(events).toHaveLength(4)
    const sseEv = events.find((e) => e.requestId === "live-sse")!
    expect(sseEv.liveChunk).toBe(2)
    expect(sseEv.status).toBe(200)
    expect(events.find((e) => e.requestId === "live-head")!.status).toBe(200)
    expect(events.find((e) => e.requestId === "live-405")!.status).toBe(405)
    expect(events.find((e) => e.requestId === "live-404")!.status).toBe(404)
  })

  test("binds request ID via WeakMap without leaking _logRequestId on ctx", async () => {
    const { events, drain } = collectEvents()
    let ctxKeys: string[] = []
    let resolvedId: string | undefined

    const server = hyper()
      .use(evlog({ service: "no-leak", silent: true, drain }))
      .get("/keys", ({ ctx }) => {
        ctxKeys = Object.keys(ctx)
        resolvedId = getRequestId(ctx)
        return { ok: true }
      })

    await server.fetch(
      new Request("http://localhost/keys", { headers: { "x-request-id": "req-clean-1" } }),
    )
    expect(ctxKeys).not.toContain("_logRequestId")
    expect(resolvedId).toBe("req-clean-1")
    expect(events[0]!.requestId).toBe("req-clean-1")
  })

  test("defers initLogger until build() and collects envConfig.secrets across all plugins", async () => {
    const { events: aEvents, drain: aDrain } = collectEvents()
    const { events: bEvents, drain: bDrain } = collectEvents()

    // Constructing an unbooted plugin must NOT overwrite the active global logger.
    initLogger({ env: { service: "active-svc" }, silent: true, drain: aDrain })
    const unbooted = evlogPlugin({ service: "unbooted-svc", silent: true, drain: bDrain })
    expect(unbooted.name).toBe("@hyper/evlog")

    const activeServer = hyper()
      .use(evlog())
      .get("/active", () => ({ ok: true }))
    await activeServer.fetch(new Request("http://localhost/active"))
    expect(aEvents).toHaveLength(1)
    expect(aEvents[0]!.service).toBe("active-svc")
    expect(bEvents).toHaveLength(0)

    // Collects secrets across multiple envConfig plugins when built.
    const multiServer = app({
      routes: [
        {
          method: "GET",
          path: "/multi",
          meta: {},
          kind: "fn",
          handler: () => {
            useLogger().set({ FIRST_SECRET: "s1", SECOND_SECRET: "s2", visible: "ok" })
            return { ok: true }
          },
        },
      ],
      plugins: [
        { name: "env-1", envConfig: { secrets: ["FIRST_SECRET"] } },
        { name: "env-2", envConfig: { secrets: ["SECOND_SECRET"] } },
        unbooted,
      ],
    })
    await multiServer.fetch(new Request("http://localhost/multi"))
    expect(bEvents).toHaveLength(1)
    expect(bEvents[0]!.service).toBe("unbooted-svc")
    expect(bEvents[0]!.FIRST_SECRET).toBe("[REDACTED]")
    expect(bEvents[0]!.SECOND_SECRET).toBe("[REDACTED]")
    expect(bEvents[0]!.visible).toBe("ok")
  })

  test("isolates env.secrets redaction per app build when an evlogPlugin instance is shared across apps", async () => {
    const events: WideEvent[] = []
    const shared = evlogPlugin({
      drain: (ctx) => {
        events.push(ctx.event)
      },
      silent: true,
    })

    const appWithSecrets = app({
      routes: [
        {
          method: "GET",
          path: "/secret",
          meta: {},
          kind: "fn",
          handler: () => {
            useLogger().set({ CUSTOM_WIDGET_VAL: "top-secret-123" })
            return { ok: true }
          },
        },
      ],
      plugins: [{ name: "env", envConfig: { secrets: ["CUSTOM_WIDGET_VAL"] } }, shared],
    })

    // Building a second app sharing the same plugin without secrets must not clobber appWithSecrets.
    const appWithoutSecrets = app({
      routes: [
        {
          method: "GET",
          path: "/public",
          meta: {},
          kind: "fn",
          handler: () => {
            useLogger().set({ CUSTOM_WIDGET_VAL: "not-redacted-here" })
            return { ok: true }
          },
        },
      ],
      plugins: [shared],
    })

    await appWithSecrets.fetch(new Request("http://localhost/secret"))
    await appWithoutSecrets.fetch(new Request("http://localhost/public"))

    expect(events).toHaveLength(2)
    expect(events[0]!.CUSTOM_WIDGET_VAL).toBe("[REDACTED]")
    expect(events[1]!.CUSTOM_WIDGET_VAL).toBe("not-redacted-here")
  })

  test("preserves decorated ctx and prior routes when composed via .use(evlog())", async () => {
    const a = new Hyper()
      .decorate(() => ({ service: "evlog-test" as const }))
      .get("/health", "ok")
      .use(evlog({ enabled: false }))
      .get("/status", ({ ctx }) => {
        ctx.log.set({ ok: true })
        return { service: ctx.service, ok: true }
      })
    type Routes = NonNullable<(typeof a)["__hyperRoutes"]>
    const _k1: keyof Routes = "/health"
    const _k2: keyof Routes = "/status"
    void [_k1, _k2]

    expect(await (await a.fetch(new Request("http://localhost/status"))).json()).toEqual({
      service: "evlog-test",
      ok: true,
    })
  })
})
