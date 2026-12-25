import { describe, expect, spyOn, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { createCron, cron, parseCron } from "../index.ts"

const NY = "America/New_York"
/** The next `n` runs. */
function runs(expression: string, from: string, n = 1, timezone = "UTC"): string[] {
  const s = parseCron(expression)
  const out: string[] = []
  let at = new Date(from)
  for (let i = 0; i < n; i++) {
    at = s.nextRun(at, timezone)
    out.push(at.toISOString().replace(".000Z", "Z"))
  }
  return out
}

describe("parseCron", () => {
  test.each(["1-7", "MON-SUN", "0-6", "*", "sun-sat"])("day of week %p is every day", (dow) => {
    const days = runs(`0 0 * * ${dow}`, "2026-01-01T12:00:00Z", 7)
    expect(days).toEqual([2, 3, 4, 5, 6, 7, 8].map((d) => `2026-01-0${d}T00:00:00Z`))
  })

  test("0 and 7 are both Sunday, and FRI-SUN is a weekend", () => {
    expect(runs("0 0 * * 0", "2026-01-01T00:00:00Z")).toEqual(["2026-01-04T00:00:00Z"])
    expect(runs("0 0 * * 7", "2026-01-01T00:00:00Z")).toEqual(["2026-01-04T00:00:00Z"])
    expect(runs("0 0 * * FRI-SUN", "2026-01-01T00:00:00Z", 4)).toEqual(
      ["02", "03", "04", "09"].map((d) => `2026-01-${d}T00:00:00Z`),
    )
  })

  test("steps, lists, and seconds", () => {
    expect(runs("*/20 9,17 * * *", "2026-01-01T09:10:00Z", 4)).toEqual(
      ["09:20", "09:40", "17:00", "17:20"].map((t) => `2026-01-01T${t}:00Z`),
    )
    expect(runs("*/30 * * * * *", "2026-01-01T00:00:10Z", 2)).toEqual([
      "2026-01-01T00:00:30Z",
      "2026-01-01T00:01:00Z",
    ])
  })

  test("with both day fields set, either one matches", () => {
    expect(runs("0 0 13 * FRI", "2026-01-10T00:00:00Z", 2)).toEqual([
      "2026-01-13T00:00:00Z",
      "2026-01-16T00:00:00Z",
    ])
  })

  test("leap days, and dates that never come", () => {
    expect(runs("0 0 29 2 *", "2026-01-01T00:00:00Z")).toEqual(["2028-02-29T00:00:00Z"])
    expect(() => runs("0 0 31 2 *", "2026-01-01T00:00:00Z")).toThrow(/no matching date/)
  })

  test.each([
    "60 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * * 13 *",
    "* * * * 8",
    "5-1 * * * *",
    "*/0 * * * *",
    "a * * * *",
    "* * * *",
    "",
    "@every 0s",
    "@every soon",
    "@every 999999999999999d",
    "SAT-MON",
  ])("refuses %p", (expression) => {
    expect(() => parseCron(expression)).toThrow(/@hyper\/cron/)
  })

  test("bounds timezone formatter cache cleanly across >128 timezones", () => {
    const s = parseCron("0 12 * * *")
    const zones = Intl.supportedValuesOf("timeZone").slice(0, 150)
    const from = new Date("2026-06-15T00:00:00Z")
    for (const tz of zones) {
      expect(s.nextRun(from, tz)).toBeInstanceOf(Date)
    }
  })
})

describe("daylight saving in New York", () => {
  test("a job inside the skipped hour runs right after it", () => {
    // 2:00 becomes 3:00 on March 8.
    expect(runs("30 2 * * *", "2026-03-07T12:00:00Z", 2, NY)).toEqual([
      "2026-03-08T07:00:00Z",
      "2026-03-09T06:30:00Z",
    ])
  })

  test("a job inside the repeated hour runs once", () => {
    // 2:00 becomes 1:00 on November 1.
    expect(runs("30 1 * * *", "2026-10-31T12:00:00Z", 2, NY)).toEqual([
      "2026-11-01T05:30:00Z",
      "2026-11-02T06:30:00Z",
    ])
  })

  test("frequent jobs keep their pace through both", () => {
    expect(runs("*/30 * * * *", "2026-03-08T06:30:00Z", 3, NY)).toEqual([
      "2026-03-08T07:00:00Z",
      "2026-03-08T07:30:00Z",
      "2026-03-08T08:00:00Z",
    ])
    expect(runs("0 * * * *", "2026-11-01T04:30:00Z", 3, NY)).toEqual([
      "2026-11-01T05:00:00Z",
      "2026-11-01T06:00:00Z",
      "2026-11-01T07:00:00Z",
    ])
  })

  test("the day after a 23-hour day isn't missed", () => {
    expect(runs("0 0 9 3 *", "2026-03-08T05:00:00Z", 1, NY)).toEqual(["2026-03-09T04:00:00Z"])
    expect(runs("0 0 * * MON", "2026-03-08T05:00:00Z", 1, NY)).toEqual(["2026-03-09T04:00:00Z"])
  })
})

describe("jobs", () => {
  test("a failing job reports its error and stays usable", async () => {
    const seen: string[] = []
    const job = createCron({
      name: "bad",
      schedule: "@hourly",
      run: () => {
        throw new Error("nope")
      },
      onError: (e, name) => seen.push(`${name}: ${(e as Error).message}`),
    })
    await job.trigger()
    await job.trigger()
    expect(seen).toEqual(["bad: nope", "bad: nope"])
    expect(job.stats()).toMatchObject({ runs: 2, errors: 2, running: false })
  })

  test("overlapping runs are skipped, or allowed on request", async () => {
    for (const [preventOverlap, runs, skipped] of [
      [true, 1, 1],
      [false, 2, 0],
    ] as const) {
      const job = createCron({
        name: "slow",
        schedule: "@hourly",
        preventOverlap,
        run: () => Bun.sleep(5),
      })
      await Promise.all([job.trigger(), job.trigger()])
      expect(job.stats()).toMatchObject({ runs, skipped })
    }
  })

  test("maxRuns stops the job", async () => {
    const job = createCron({ name: "few", schedule: "@every 5ms", maxRuns: 2, run: () => {} })
    job.start()
    await Bun.sleep(60)
    expect(job.stats()).toMatchObject({ runs: 2, active: false, nextRunAt: null })
  })

  test("a far-off date doesn't overflow the timer and fire at once", async () => {
    const timer = spyOn(globalThis, "setTimeout")
    const job = createCron({ name: "rare", schedule: "0 0 29 2 *", run: () => {} })
    job.start()
    const delay = timer.mock.calls.at(-1)![1] as number
    job.stop()
    timer.mockRestore()
    expect(delay).toBeLessThanOrEqual(2_147_483_647)
  })

  test("the plugin refuses duplicate names and unknown triggers", async () => {
    const job = { name: "a", schedule: "@daily", run: () => {} }
    expect(() => cron([job, job])).toThrow(/duplicate/)
    const app = new Hyper().use(cron({ ...job, autoStart: false })).get("/", async ({ ctx }) => {
      const missing = await ctx.cron!.trigger("b").catch((e: Error) => e.message)
      return { active: ctx.cron!.get("a")!.isActive, missing }
    })
    const res = await app.fetch(new Request("http://local/"))
    expect(await res.json()).toEqual({ active: false, missing: '@hyper/cron: unknown job "b".' })
  })

  test("validates maxRuns and timezone eagerly and enforces maxRuns: 0 and concurrency bounds", async () => {
    expect(() =>
      createCron({ name: "neg", schedule: "@hourly", maxRuns: -1, run: () => {} }),
    ).toThrow(/maxRuns/)
    expect(() =>
      createCron({ name: "frac", schedule: "@hourly", maxRuns: 1.5, run: () => {} }),
    ).toThrow(/maxRuns/)
    expect(() =>
      createCron({ name: "tz", schedule: "@hourly", timezone: "Invalid/Zone", run: () => {} }),
    ).toThrow(/invalid timezone/)
    expect(() =>
      cron({ name: "tz-plugin", schedule: "@hourly", timezone: "Invalid/Zone", run: () => {} }),
    ).toThrow(/invalid timezone/)

    let zeroCount = 0
    const zeroJob = createCron({
      name: "zero",
      schedule: "@every 5ms",
      maxRuns: 0,
      runOnInit: true,
      run: () => {
        zeroCount += 1
      },
    })
    zeroJob.start()
    await zeroJob.trigger()
    await Bun.sleep(20)
    expect(zeroCount).toBe(0)
    expect(zeroJob.stats()).toMatchObject({ runs: 0, active: false })

    let concurrentCount = 0
    const capped = createCron({
      name: "capped",
      schedule: "@hourly",
      preventOverlap: false,
      maxRuns: 2,
      run: async () => {
        concurrentCount += 1
        await Bun.sleep(10)
      },
    })
    await Promise.all([capped.trigger(), capped.trigger(), capped.trigger(), capped.trigger()])
    expect(concurrentCount).toBe(2)
    expect(capped.stats().runs).toBe(2)
  })

  test("parseCron rejects Object.prototype property names cleanly without TypeError", () => {
    for (const key of ["constructor", "__proto__", "toString", "valueOf"]) {
      expect(() => parseCron(key)).toThrow(/expected 5 or 6/i)
    }
  })
})
