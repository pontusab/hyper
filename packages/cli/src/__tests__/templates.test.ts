/** Runs every `hyper init` template against the components in this repo. */

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { TEMPLATES } from "../templates.ts"

type App = { fetch(req: Request): Response | Promise<Response> }

const PACKAGES = resolve(import.meta.dir, "../../..")
const root = await mkdtemp(join(tmpdir(), "hyper-templates-"))
afterAll(() => rm(root, { recursive: true, force: true }))

async function load(name: string): Promise<App> {
  const dir = join(root, name)
  const app = TEMPLATES[name]!.files["src/app.ts"]!
  await Bun.write(join(dir, "src/app.ts"), app)
  await Bun.write(
    join(dir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { paths: { "@hyper/*": [`${PACKAGES}/*/src/index.ts`] } } }),
  )
  return ((await import(join(dir, "src/app.ts"))) as { default: App }).default
}

const get = (app: App, path: string, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`http://localhost${path}`, { headers }))

describe("init templates", () => {
  test.each(Object.keys(TEMPLATES))("%s boots and answers /health", async (name) => {
    const res = await get(await load(name), "/health")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  test("production has CORS, health probes, rate limiting, and docs", async () => {
    const app = await load("production")
    const res = await get(app, "/items", { origin: "http://localhost:3000" })
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:3000")
    expect(res.headers.get("ratelimit-limit")).toBe("120")
    expect((await get(app, "/healthz")).status).toBe(200)
    const spec = (await (await get(app, "/openapi.json")).json()) as { paths: object }
    expect(Object.keys(spec.paths)).toContain("/items")
  })
})
