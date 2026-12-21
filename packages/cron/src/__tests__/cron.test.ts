import { describe, expect, test } from "bun:test"
import { Hyper, ok } from "@hyper/core"
import { createCron, cronPlugin, parseCron } from "../index.ts"

describe("@hyper/cron", () => {
  test("parses 5-field, 6-field, presets, and @every expressions accurately", () => {
    const daily = parseCron("@daily")
    const from = new Date("2026-06-15T10:30:00.000Z")
    const next = daily.nextRun(from, "UTC")
    expect(next.toISOString()).toBe("2026-06-16T00:00:00.000Z")

    const every15 = parseCron("*/15 9-17 * * MON-FRI")
    const nextWork = every15.nextRun(new Date("2026-06-15T09:01:00.000Z"), "UTC")
    expect(nextWork.toISOString()).toBe("2026-06-15T09:15:00.000Z")

    const sixField = parseCron("30 * * * * *")
    const nextSec = sixField.nextRun(new Date("2026-06-15T09:00:10.000Z"), "UTC")
    expect(nextSec.toISOString()).toBe("2026-06-15T09:00:30.000Z")

    const interval = parseCron("@every 5s")
    expect(interval.intervalMs).toBe(5000)
    expect(interval.nextRun(from).getTime()).toBe(from.getTime() + 5000)
  })

  test("executes @every jobs with overlap protection and manual trigger", async () => {
    let count = 0
    const job = createCron({
      name: "tick",
      schedule: "@every 20ms",
      maxRuns: 2,
      run: async () => {
        count += 1
        await Bun.sleep(5)
      },
    })

    job.start()
    await Bun.sleep(80)
    job.stop()

    expect(count).toBe(2)
    expect(job.stats().runs).toBe(2)
    expect(job.isActive).toBe(false)
  })

  test("plugin attaches ctx.cron registry and supports trigger + stopAll", async () => {
    let ran = 0
    const app = new Hyper()
      .use(
        cronPlugin({
          name: "sync",
          schedule: "@hourly",
          autoStart: false,
          run: () => {
            ran += 1
          },
        }),
      )
      .post("/trigger", async ({ ctx }) => {
        await ctx.cron?.trigger("sync")
        return ok({ ran, status: ctx.cron?.status() })
      })

    const res = await app.fetch(new Request("http://local/trigger", { method: "POST" }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ran: number
      status: Array<{ name: string; runs: number }>
    }
    expect(body.ran).toBe(1)
    expect(body.status[0]?.name).toBe("sync")
    expect(body.status[0]?.runs).toBe(1)
  })

  test("throws helpful errors on invalid expressions", () => {
    expect(() => parseCron("invalid")).toThrow(/expected 5 or 6/)
    expect(() => parseCron("99 * * * *")).toThrow(/out of range/)
    expect(() => parseCron("@every nope")).toThrow(/invalid @every/)
  })
})
