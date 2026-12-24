import { describe, expect, test } from "bun:test"
import { scheduled } from "../workers.ts"

describe("scheduled()", () => {
  test("runs every job with the schedule that fired, and no other", async () => {
    const ran: string[] = []
    const job = (name: string, schedule: string) => ({
      name,
      schedule,
      run: () => void ran.push(name),
    })
    const handler = scheduled([
      job("a", "0 9 * * MON"),
      job("b", "*/5 * * * *"),
      job("c", "0 9 * * MON"),
    ])

    await handler({ cron: "0 9 * * MON" })

    expect(ran).toEqual(["a", "c"])
  })

  test("reports a failure and rejects, after the other jobs ran", async () => {
    const seen: unknown[] = []
    const error = new Error("no database")
    const handler = scheduled([
      {
        name: "bad",
        schedule: "0 9 * * *",
        run: () => Promise.reject(error),
        onError: (...args) => void seen.push(args),
      },
      { name: "good", schedule: "0 9 * * *", run: () => void seen.push("good") },
    ])

    const failure = await handler({ cron: "0 9 * * *" }).catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toEqual([error])
    expect(seen).toContainEqual("good")
    expect(seen).toContainEqual([error, "bad"])
  })

  test("rejects a trigger that no job has", async () => {
    await expect(scheduled([])({ cron: "0 9 * * *" })).rejects.toThrow(
      'no job has the schedule "0 9 * * *"',
    )
  })

  test.each([
    ["0 9 * * 1", "1 = Sunday"],
    ["0 9 * * 1-5", "1 = Sunday"],
    ["@daily", "five fields"],
    ["@every 30s", "five fields"],
    ["*/10 * * * * *", "five fields"],
    ["not a schedule", "@hyper/cron"],
  ])("refuses %p at startup", (schedule, message) => {
    expect(() => scheduled([{ name: "job", schedule, run: () => {} }])).toThrow(message)
  })
})
