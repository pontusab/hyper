import { describe, expect, spyOn, test } from "bun:test"
import { Hyper, ok } from "@hyper/core"
import { health } from "../index.ts"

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
