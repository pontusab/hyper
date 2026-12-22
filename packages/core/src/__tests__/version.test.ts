import { expect, spyOn, test } from "bun:test"
import pkg from "../../package.json"
import { Hyper } from "../index.ts"

// Core is copied into projects without its package.json, so the version is written in the source.
test("the startup message shows the version in package.json", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {})
  try {
    const app = new Hyper().get("/", () => "ok").listen({ port: 0, banner: true })
    await app.close()
    expect(String(log.mock.calls[0]?.[0])).toContain(` ${pkg.version} listening on `)
  } finally {
    log.mockRestore()
  }
})
