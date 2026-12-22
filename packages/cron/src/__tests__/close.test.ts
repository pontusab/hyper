import { expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { cron } from "../index.ts"

test("closing the app stops its jobs", async () => {
  let runs = 0
  const app = new Hyper()
    .use(cron({ name: "tick", schedule: "@every 10ms", run: () => void runs++ }))
    .get("/", () => "ok")
  await app.fetch(new Request("http://x/"))
  await Bun.sleep(50)
  expect(runs).toBeGreaterThan(0)
  await app.close()
  const after = runs
  await Bun.sleep(50)
  expect(runs).toBe(after)
})
