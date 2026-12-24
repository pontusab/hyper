import { expect, test } from "bun:test"
import { Hyper, testApp } from "@hyper/core"
import { createCron, cron } from "../index.ts"

test("closing the app stops its jobs and awaits in-flight runs", async () => {
  let started = 0
  let finished = 0
  const app = new Hyper()
    .use(
      cron({
        name: "tick",
        schedule: "@every 10ms",
        run: async () => {
          started += 1
          await Bun.sleep(30)
          finished += 1
        },
      }),
    )
    .get("/", () => "ok")
  await app.fetch(new Request("http://x/"))
  await Bun.sleep(25)
  expect(started).toBeGreaterThan(0)
  await app.close()
  expect(finished).toBe(started)
  const after = finished
  await Bun.sleep(50)
  expect(finished).toBe(after)
})

test("CronJob supports drain() and Symbol.asyncDispose", async () => {
  let done = false
  {
    await using job = createCron({
      name: "slow",
      schedule: "@hourly",
      run: async () => {
        await Bun.sleep(25)
        done = true
      },
    })
    void job.trigger()
    expect(job.isRunning).toBe(true)
  }
  expect(done).toBe(true)
})

test("cloned apps isolate cron job state and disposal", async () => {
  let runs = 0
  const base = new Hyper()
    .use(
      cron({
        name: "isolated",
        schedule: "@every 15ms",
        autoStart: false,
        run: () => {
          runs += 1
        },
      }),
    )
    .post("/run", async ({ ctx }) => {
      await ctx.cron!.trigger("isolated")
      return { runs: ctx.cron!.get("isolated")!.stats().runs }
    })
    .get("/start", ({ ctx }) => {
      ctx.cron!.get("isolated")!.start()
      return { active: ctx.cron!.get("isolated")!.isActive }
    })
    .get("/active", ({ ctx }) => ({ active: ctx.cron!.get("isolated")!.isActive }))

  const app1 = base.build()
  const app2 = testApp(app1)

  const r1 = await app1.fetch(new Request("http://x/run", { method: "POST" }))
  const r2 = await app2.fetch(new Request("http://x/run", { method: "POST" }))
  expect(await r1.json()).toEqual({ runs: 1 })
  expect(await r2.json()).toEqual({ runs: 1 })
  expect(runs).toBe(2)

  await app1.fetch(new Request("http://x/start"))
  await app2.fetch(new Request("http://x/start"))
  await app1.dispose()

  const a2Status = await (await app2.fetch(new Request("http://x/active"))).json()
  expect(a2Status).toEqual({ active: true })
  await app2.dispose()
})
