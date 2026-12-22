import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { type CronJob, type CronJobConfig, createCron } from "../index.ts"

const jobs: CronJob[] = []
let printed: ReturnType<typeof spyOn<Console, "error">>
beforeEach(() => {
  printed = spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  for (const job of jobs.splice(0)) job.stop()
  printed.mockRestore()
})

function start(config: Partial<CronJobConfig> & Pick<CronJobConfig, "run">): CronJob {
  const job = createCron({ name: "job", schedule: "@every 20ms", ...config })
  jobs.push(job)
  job.start()
  return job
}

describe("overlap", () => {
  function slow() {
    const seen = { active: 0, most: 0 }
    const run = async () => {
      seen.most = Math.max(seen.most, ++seen.active)
      await Bun.sleep(150)
      seen.active--
    }
    return { seen, run }
  }

  test("is prevented by default, and the skipped ticks are counted", async () => {
    const { seen, run } = slow()
    const job = start({ run })
    await Bun.sleep(130)
    expect(seen.most).toBe(1)
    expect(job.stats().skipped).toBeGreaterThan(0)
    expect(job.isRunning).toBe(true)
  })

  test("happens with preventOverlap: false", async () => {
    const { seen, run } = slow()
    const job = start({ run, preventOverlap: false })
    await Bun.sleep(130)
    expect(seen.most).toBeGreaterThan(1)
    expect(job.stats().skipped).toBe(0)
  })

  test("never exceeds maxRuns", async () => {
    const { run } = slow()
    const job = start({ run, preventOverlap: false, maxRuns: 2 })
    await Bun.sleep(350)
    expect(job.stats()).toMatchObject({ runs: 2, active: false, running: false })
  })
})

describe("errors", () => {
  const fail = () => {
    throw new Error("job failed")
  }

  test.each([
    [
      "throws",
      () => {
        throw new Error("reporting failed")
      },
    ],
    [
      "rejects",
      async () => {
        throw new Error("reporting failed")
      },
    ],
  ])("the job goes on when onError %s", async (_, onError) => {
    const job = start({ run: fail, onError })
    await Bun.sleep(150)
    expect(job.stats().runs).toBeGreaterThan(1)
    expect(job.stats().errors).toBe(job.stats().runs)
    const text = printed.mock.calls.flat().map(String).join("\n")
    expect(text).toContain("reporting failed")
    expect(text).toContain("job failed")
  })

  test("are printed when there is no onError", async () => {
    await createCron({ name: "nightly", schedule: "@daily", run: fail }).trigger()
    expect(printed.mock.calls[0]?.map(String).join(" ")).toMatch(/"nightly" failed.*job failed/s)
  })

  test("are left to onError when there is one", async () => {
    const seen: unknown[] = []
    const onError = (error: unknown, name: string) => void seen.push(name, String(error))
    await createCron({ name: "nightly", schedule: "@daily", run: fail, onError }).trigger()
    expect(seen).toEqual(["nightly", "Error: job failed"])
    expect(printed).not.toHaveBeenCalled()
  })
})

test("a tick isn't run twice when the timer fires early", async () => {
  const ticks: number[] = []
  start({ schedule: "* * * * * *", run: () => void ticks.push(Math.round(Date.now() / 1000)) })
  await Bun.sleep(3200)
  expect(ticks.length).toBeGreaterThanOrEqual(3)
  expect(new Set(ticks).size).toBe(ticks.length)
}, 10_000)
