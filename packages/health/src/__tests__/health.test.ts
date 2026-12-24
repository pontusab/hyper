import { describe, expect, spyOn, test } from "bun:test"
import { Hyper, ok } from "@hyper/core"
import { createHealthController, health } from "../index.ts"

describe("@hyper/health", () => {
  test("keeps failure details out of the response and logs them once per outage", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    let up = false
    const check = () => {
      if (!up) throw new Error("connect ECONNREFUSED postgres://admin:hunter2@10.0.0.3")
    }
    const app = new Hyper().use(health({ checks: { db: check } }))
    const probe = async () => (await app.fetch(new Request("http://local/readyz"))).text()

    expect(await probe()).not.toContain("hunter2")
    await probe()
    expect(logged).toHaveBeenCalledTimes(1)
    up = true
    await probe()
    up = false
    await probe()
    expect(logged).toHaveBeenCalledTimes(2)
    logged.mockRestore()
  })

  test("serves /livez, /readyz, and /healthz with parallel checks", async () => {
    let dbUp = true
    const app = new Hyper()
      .use(
        health({
          timeoutMs: 100,
          exposeErrors: true,
          checks: {
            db: () => (dbUp ? { ok: true } : { ok: false, message: "connection lost" }),
            cache: async () => true,
          },
        }),
      )
      .post("/drain", ({ ctx }) => {
        ctx.health?.setDraining(true)
        return ok({ draining: ctx.health?.draining })
      })

    const live = await app.fetch(new Request("http://local/livez"))
    expect(live.status).toBe(200)

    const ready = await app.fetch(new Request("http://local/readyz"))
    expect(ready.status).toBe(200)
    const report = (await ready.json()) as {
      status: string
      checks: Record<string, { status: string }>
    }
    expect(report.status).toBe("ok")
    expect(report.checks.db?.status).toBe("pass")
    expect(report.checks.cache?.status).toBe("pass")

    // Degraded check flips readiness to 503
    dbUp = false
    const degraded = await app.fetch(new Request("http://local/healthz"))
    expect(degraded.status).toBe(503)
    const degJson = (await degraded.json()) as {
      status: string
      checks: { db: { message: string } }
    }
    expect(degJson.status).toBe("degraded")
    expect(degJson.checks.db.message).toBe("connection lost")

    // Drain mode flips readiness to 503 while /livez remains 200
    dbUp = true
    await app.fetch(new Request("http://local/drain", { method: "POST" }))
    expect((await app.fetch(new Request("http://local/livez"))).status).toBe(200)
    const draining = await app.fetch(new Request("http://local/readyz"))
    expect(draining.status).toBe(503)
    expect(((await draining.json()) as { status: string }).status).toBe("draining")
  })

  test("enforces per-check timeout and supports result caching", async () => {
    let calls = 0
    const app = new Hyper().use(
      health({
        timeoutMs: 25,
        exposeErrors: true,
        cacheMs: 5_000,
        checks: {
          fast: () => {
            calls += 1
          },
          slow: async () => {
            await Bun.sleep(100)
          },
        },
      }),
    )

    const r1 = await app.fetch(new Request("http://local/healthz"))
    expect(r1.status).toBe(503)
    const j1 = (await r1.json()) as { checks: { slow: { message: string } } }
    expect(j1.checks.slow.message).toContain("Timed out")

    const r2 = await app.fetch(new Request("http://local/healthz"))
    expect(r2.status).toBe(503)
    expect(calls).toBe(1)
  })
})

describe("optional checks", () => {
  const probe = async (app: Hyper, path = "/readyz") => {
    const res = await app.fetch(new Request(`http://local${path}`))
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }

  test("a failing optional check is reported without failing the probe", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => {})
    let db = true
    const app = new Hyper().use(
      health({ checks: { db: () => db, search: { check: () => false, required: false } } }),
    ) as unknown as Hyper
    const up = await probe(app)
    expect(up.status).toBe(200)
    expect(up.body.status).toBe("ok")
    expect(up.body.checks.search).toMatchObject({ status: "fail", required: false })
    db = false
    expect((await probe(app)).status).toBe(503)
    quiet.mockRestore()
  })

  test("checks are required unless they say otherwise, also when registered later", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => {})
    const c = createHealthController({ checks: { a: { check: () => false } } })
    expect((await c.runChecks()).status).toBe("degraded")
    c.registerCheck("a", { check: () => false, required: false })
    expect((await c.runChecks()).status).toBe("ok")
    c.registerCheck("b", () => false)
    expect((await c.runChecks()).status).toBe("degraded")
    c.removeCheck("b")
    expect((await c.runChecks()).status).toBe("ok")
    quiet.mockRestore()
  })

  test("a hanging check times out", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => {})
    const app = new Hyper().use(
      health({ timeoutMs: 20, checks: { slow: () => new Promise<void>(() => {}) } }),
    ) as unknown as Hyper
    expect((await probe(app)).status).toBe(503)
    quiet.mockRestore()
  })

  test("cacheMs runs the checks once for a burst of probes", async () => {
    let runs = 0
    const check = async () => {
      runs++
      await Bun.sleep(10)
    }
    const app = new Hyper().use(
      health({ cacheMs: 60_000, checks: { db: check } }),
    ) as unknown as Hyper
    // Concurrent burst coalesces onto a single in-flight check execution.
    await Promise.all([probe(app), probe(app), probe(app), probe(app), probe(app)])
    expect(runs).toBe(1)
  })

  test("strips both message and details when exposeErrors is false and suppresses late rejections after timeout", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => {})
    const app = new Hyper().use(
      health({
        timeoutMs: 15,
        checks: {
          secret: () => ({
            ok: false,
            message: "internal db host",
            details: { dsn: "postgres://secret" },
          }),
          lateReject: async () => {
            await Bun.sleep(30)
            throw new Error("late failure after timeout")
          },
        },
      }),
    ) as unknown as Hyper
    const res = await probe(app)
    expect(res.status).toBe(503)
    expect(res.body.checks.secret.message).toBeUndefined()
    expect(res.body.checks.secret.details).toBeUndefined()
    await Bun.sleep(45)
    quiet.mockRestore()
  })

  test("paths can be moved or turned off, and other methods aren't probes", async () => {
    const app = new Hyper().use(health({ path: "/status", livenessPath: false }))
    const status = async (path: string, method = "GET") =>
      (await app.fetch(new Request(`http://local${path}`, { method }))).status
    expect(await status("/status")).toBe(200)
    expect(await status("/healthz")).toBe(404)
    expect(await status("/livez")).toBe(404)
    expect(await status("/readyz", "HEAD")).toBe(200)
    expect(await status("/readyz", "POST")).toBe(404)
  })
})
