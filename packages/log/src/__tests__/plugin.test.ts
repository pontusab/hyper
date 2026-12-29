import { describe, expect, test } from "bun:test"
import {
  Hyper,
  HyperError,
  type StandardSchemaV1,
  app,
  defineEnv,
  getRequestId,
  ok,
  route,
} from "@hyper/core"
import { log, memoryDrain } from "../index.ts"

describe("@hyper/log plugin", () => {
  test("emits one wide event per request with status + duration", async () => {
    const drain = memoryDrain()
    const r = route.get("/ping").handle(() => ok({ ok: true }))
    const a = app({
      routes: [r],
      plugins: [log({ drains: [drain], service: "test", clock: () => 1_700_000_000_000 })],
    })
    const res = await a.fetch(new Request("http://localhost/ping"))
    expect(res.status).toBe(200)
    expect(drain.events).toHaveLength(1)
    const event = drain.events[0]!
    expect(event.level).toBe("info")
    expect(event.msg).toBe("request")
    expect(event.status).toBe(200)
    expect(event.method).toBe("GET")
    expect(event.path).toBe("/ping")
    expect(event.service).toBe("test")
    expect(event.request_id).toEqual(expect.any(String))
  })

  test("redacts sensitive fields set on ctx.log", async () => {
    const drain = memoryDrain()
    const r = route.get("/login").handle((c) => {
      const log = (c.ctx as unknown as { log: { set: (f: object) => void } }).log
      log?.set({ user: { id: "u1", password: "hunter2", token: "t" } })
      return ok({ ok: true })
    })
    const a = app({ routes: [r], plugins: [log({ drains: [drain] })] })
    await a.fetch(new Request("http://localhost/login"))
    const event = drain.events[0] as unknown as {
      user: { id: string; password: string; token: string }
    }
    expect(event.user.password).toBe("[REDACTED]")
    expect(event.user.token).toBe("[REDACTED]")
    expect(event.user.id).toBe("u1")
  })

  test("on 500 the event is level=error with err.why/fix", async () => {
    const drain = memoryDrain()
    const r = route.get("/boom").handle(() => {
      throw Object.assign(new Error("boom"), { why: "test", fix: "do x" })
    })
    const a = app({ routes: [r], plugins: [log({ drains: [drain] })] })
    const res = await a.fetch(new Request("http://localhost/boom"))
    expect(res.status).toBe(500)
    expect(drain.events[0]!.level).toBe("error")
  })

  test("reuses x-request-id from inbound header", async () => {
    const drain = memoryDrain()
    const r = route.get("/").handle(() => ok({}))
    const a = app({ routes: [r], plugins: [log({ drains: [drain] })] })
    await a.fetch(new Request("http://localhost/", { headers: { "x-request-id": "req_abc" } }))
    expect(drain.events[0]!.request_id).toBe("req_abc")
  })

  test("redacts fields listed in env.secrets automatically", async () => {
    const drain = memoryDrain()
    const r = route.get("/").handle((c) => {
      const l = (c.ctx as unknown as { log?: { set: (f: object) => void } }).log
      l?.set({
        config: { DATABASE_URL: "postgres://app:hunter2@db/x", host: "db" },
        db: { url: "postgres://nested:secret@db/y" },
      })
      return ok({ ok: true })
    })
    const a = app({
      routes: [r],
      plugins: [
        defineEnv({
          secrets: ["DATABASE_URL", "db.url"],
          source: { DATABASE_URL: "postgres://app:hunter2@db/x" },
        }),
        log({ drains: [drain] }),
      ],
    })
    await a.fetch(new Request("http://localhost/"))
    const ev = drain.events[0] as unknown as {
      config: { DATABASE_URL: string; host: string }
      db: { url: string }
    }
    expect(ev.config.DATABASE_URL).toBe("[REDACTED]")
    expect(ev.config.host).toBe("db")
    expect(ev.db.url).toBe("[REDACTED]")
  })

  test("does not leak underscore properties on ctx and binds request ID via getRequestId()", async () => {
    const drain = memoryDrain()
    let seenKeys: string[] = []
    let seenReqId: string | undefined
    const r = route.get("/check").handle(({ ctx }) => {
      seenKeys = Object.keys(ctx)
      seenReqId = getRequestId(ctx)
      return ok({ ok: true })
    })
    const a = app({
      routes: [r],
      plugins: [log({ drains: [drain], clock: () => 0 })],
    })
    await a.fetch(
      new Request("http://localhost/check", { headers: { "x-request-id": "req-ok-1" } }),
    )
    expect(seenKeys).not.toContain("_logRequestId")
    expect(seenKeys).not.toContain("_logStartedAt")
    expect(seenReqId).toBe("req-ok-1")
    // clock() === 0 must still emit duration_ms: 0 instead of omitting it.
    expect(drain.events[0]!.duration_ms).toBe(0)
  })

  test("sanitizes unsafe x-request-id headers instead of trusting them", async () => {
    const drain = memoryDrain()
    const r = route.get("/").handle(() => ok({}))
    const a = app({ routes: [r], plugins: [log({ drains: [drain] })] })
    const bad = 'req_"injected"'
    await a.fetch(new Request("http://localhost/", { headers: { "x-request-id": bad } }))
    expect(drain.events[0]!.request_id).not.toBe(bad)
    expect(typeof drain.events[0]!.request_id).toBe("string")
  })

  test("logs errors thrown in .derive() before request.before runs", async () => {
    const drain = memoryDrain()
    const server = new Hyper()
      .derive(() => {
        throw new HyperError({ status: 401, code: "unauth", message: "No token" })
      })
      .use(log({ drains: [drain] }))
      .get("/me", () => ({ ok: true }))

    const res = await server.fetch(new Request("http://localhost/me"))
    expect(res.status).toBe(401)
    expect(drain.events).toHaveLength(1)
    expect(drain.events[0]).toMatchObject({
      level: "warn",
      msg: "request_error",
      status: 401,
      route: "/me",
    })
  })

  test("uses accurate 400/413 statuses for validation, prototype pollution, and body limit errors", async () => {
    const drain = memoryDrain()
    const bodySchema: StandardSchemaV1<unknown, { name: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate(v) {
          if (
            typeof v === "object" &&
            v !== null &&
            typeof (v as { name?: unknown }).name === "string"
          ) {
            return { value: v as { name: string } }
          }
          return { issues: [{ message: "name required", path: ["name"] }] }
        },
      },
    }
    const server = new Hyper({ security: { bodyLimitBytes: 64 } })
      .use(log({ drains: [drain] }))
      .post("/items", { body: bodySchema }, ({ body }) => ({ ok: body.name }))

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
        body: '{"__proto__":{"polluted":true},"name":"ok"}',
      }),
    )
    expect(r2.status).toBe(400)

    const r3 = await server.fetch(
      new Request("http://localhost/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "x".repeat(200) }),
      }),
    )
    expect(r3.status).toBe(413)

    expect(drain.events.map((e) => [e.status, e.level])).toEqual([
      [400, "warn"],
      [400, "warn"],
      [413, "warn"],
    ])
  })

  test("logs custom validationErrorStatus (422) and sanitized onValidationError HyperError", async () => {
    const drain = memoryDrain()
    const bodySchema: StandardSchemaV1<unknown, { email: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate() {
          return { issues: [{ message: 'Invalid email: received "secret-pii"', path: ["email"] }] }
        },
      },
    }
    const server = new Hyper({
      validationErrorStatus: 422,
      onValidationError({ error }) {
        return new HyperError({
          status: error.status,
          code: "validation_failed",
          message: "Validation failed.",
        })
      },
    })
      .use(log({ drains: [drain] }))
      .post("/signup", { body: bodySchema }, ({ body }) => body)

    const res = await server.fetch(
      new Request("http://localhost/signup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "secret-pii" }),
      }),
    )
    expect(res.status).toBe(422)
    expect(drain.events).toHaveLength(1)
    expect(drain.events[0]!.status).toBe(422)
    expect((drain.events[0]!.err as { message?: string }).message).toBe("Validation failed.")
    expect(JSON.stringify(drain.events[0])).not.toContain("secret-pii")
  })

  test("adds custom redact names to the defaults instead of replacing them", async () => {
    const drain = memoryDrain()
    const r = route.get("/billing").handle(({ ctx }) => {
      const l = (ctx as unknown as { log?: { set: (f: object) => void } }).log
      l?.set({
        password: "hunter2",
        iban: "SE123",
        accessToken: "a1",
        user: { clientSecret: "s1" },
      })
      return ok({ ok: true })
    })
    const a = app({ routes: [r], plugins: [log({ drains: [drain], redact: ["iban"] })] })
    await a.fetch(new Request("http://localhost/billing"))
    expect(drain.events[0]).toMatchObject({
      password: "[REDACTED]",
      iban: "[REDACTED]",
      accessToken: "[REDACTED]",
      user: { clientSecret: "[REDACTED]" },
    })
  })

  test("collects envConfig.secrets across all plugins and isolates per-build redact state", async () => {
    const drain = memoryDrain()
    const sharedPlugin = log({ drains: [drain] })

    const r = route.get("/").handle(({ ctx }) => {
      const l = (ctx as unknown as { log?: { set: (f: object) => void } }).log
      l?.set({ SECRET_A: "valA", SECRET_B: "valB", SECRET_C: "valC" })
      return ok({ ok: true })
    })

    const app1 = app({
      routes: [r],
      plugins: [
        { name: "env-a", envConfig: { secrets: ["SECRET_A"] } },
        { name: "env-b", envConfig: { secrets: ["SECRET_B"] } },
        sharedPlugin,
      ],
    })

    const app2 = app({
      routes: [r],
      plugins: [{ name: "env-c", envConfig: { secrets: ["SECRET_C"] } }, sharedPlugin],
    })

    await app1.fetch(new Request("http://localhost/"))
    await app2.fetch(new Request("http://localhost/"))

    expect(drain.events[0]).toMatchObject({
      SECRET_A: "[REDACTED]",
      SECRET_B: "[REDACTED]",
      SECRET_C: "valC",
    })
    expect(drain.events[1]).toMatchObject({
      SECRET_A: "valA",
      SECRET_B: "valB",
      SECRET_C: "[REDACTED]",
    })
  })
})
