import { describe, expect, test } from "bun:test"
import * as proxy from "../../packages/proxy/src/index.ts"
import * as webhook from "../../packages/webhook/src/index.ts"

describe("functions that are a plugin or route-level, depending on config", () => {
  test("proxy() is a plugin with `prefix`, a forwarder without", () => {
    expect(proxy.proxy({ prefix: "/api", target: "http://up.test" })).toHaveProperty("request")
    expect(proxy.proxy({ target: "http://up.test" })).toBeFunction()
  })

  test("webhook() is a plugin with `path`, middleware without", () => {
    expect(webhook.webhook({ path: "/hook", secret: "s" })).toHaveProperty("request")
    expect(webhook.webhook({ secret: "s" })).toBeFunction()
  })

  test("webhook() refuses an undefined path instead of verifying nothing", () => {
    const path = undefined as unknown as string
    expect(() => webhook.webhook({ path, secret: "s" })).toThrow(/path/)
  })
})
