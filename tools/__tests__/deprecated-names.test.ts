/** The names used up to 1.0.1 must keep working: components are copied into user projects. */

import { describe, expect, test } from "bun:test"
import * as cors from "../../packages/cors/src/index.ts"
import * as cron from "../../packages/cron/src/index.ts"
import * as csp from "../../packages/csp/src/index.ts"
import * as devMcp from "../../packages/dev-mcp/src/index.ts"
import * as health from "../../packages/health/src/index.ts"
import * as llmsTxt from "../../packages/llms-txt/src/index.ts"
import * as log from "../../packages/log/src/index.ts"
import * as proxy from "../../packages/proxy/src/index.ts"
import * as rateLimit from "../../packages/rate-limit/src/index.ts"
import * as staticFiles from "../../packages/static/src/index.ts"
import * as webhook from "../../packages/webhook/src/index.ts"

describe("deprecated names", () => {
  test.each([
    ["corsPlugin", cors.corsPlugin, cors.cors],
    ["cronPlugin", cron.cronPlugin, cron.cron],
    ["cspPlugin", csp.cspPlugin, csp.csp],
    ["devMcpPlugin", devMcp.devMcpPlugin, devMcp.devMcp],
    ["healthPlugin", health.healthPlugin, health.health],
    ["llmsTxtPlugin", llmsTxt.llmsTxtPlugin, llmsTxt.llmsTxt],
    ["hyperLog", log.hyperLog, log.log],
    ["authRateLimitPlugin", rateLimit.authRateLimitPlugin, rateLimit.authRateLimit],
    ["staticPlugin", staticFiles.staticPlugin, staticFiles.staticFiles],
  ] as [string, unknown, unknown][])("%s is the renamed function", (_name, old, current) => {
    expect(old).toBeFunction()
    expect(old).toBe(current)
  })

  test("proxyPlugin and webhookPlugin still return plugins", () => {
    expect(proxy.proxyPlugin({ prefix: "/api", target: "http://up.test" }).name).toBe(
      "@hyper/proxy",
    )
    expect(webhook.webhookPlugin({ path: "/hook", secret: "s" }).name).toBe("@hyper/webhook")
  })
})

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
