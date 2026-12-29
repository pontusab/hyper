/** Runs every `hyper init` template against the components in this repo. */

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "../args.ts"
import { runInit } from "../commands/init.ts"
import { TEMPLATES } from "../templates.ts"

type App = { fetch(req: Request): Response | Promise<Response> }

const PACKAGES = resolve(import.meta.dir, "../../..")
const NODE_MODULES = resolve(PACKAGES, "../node_modules/.bun/node_modules")
const root = await mkdtemp(join(tmpdir(), "hyper-templates-"))
afterAll(() => rm(root, { recursive: true, force: true }))

async function load(name: string): Promise<App> {
  const dir = join(root, name)
  for (const [rel, contents] of Object.entries(TEMPLATES[name]!.files)) {
    if (rel.startsWith("src/")) {
      await Bun.write(join(dir, rel), contents)
    }
  }
  await symlink(NODE_MODULES, join(dir, "node_modules")).catch(() => {})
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

  test("react serves /api/todos, JSON 404 on /api/*, and HTML on /", async () => {
    const app = await load("react")
    const todosRes = await get(app, "/api/todos")
    expect(todosRes.status).toBe(200)
    expect(Array.isArray(await todosRes.json())).toBe(true)

    const missingApi = await get(app, "/api/does-not-exist")
    expect(missingApi.status).toBe(404)

    const pageRes = await get(app, "/")
    expect(pageRes.status).toBe(200)
    expect(pageRes.headers.get("content-type")).toContain("text/html")
  })
})

describe("init --runtime cloudflare and node", () => {
  test("scaffolds a zero-nodejs_compat Cloudflare Worker copy-in app that bundles cleanly", async () => {
    const dir = join(root, "cf-worker-app")
    const code = await runInit(
      parseArgs([
        "init",
        "minimal",
        "--runtime",
        "cloudflare",
        "--dir",
        dir,
        "--offline",
        "--no-install",
        "--yes",
        "--quiet",
      ]),
    )
    expect(code).toBe(0)

    const cfg = JSON.parse(await readFile(join(dir, "hyper.config.json"), "utf8")) as {
      runtime?: string
    }
    expect(cfg.runtime).toBe("cloudflare")

    const wrangler = await readFile(join(dir, "wrangler.jsonc"), "utf8")
    expect(wrangler).toContain(`"name": "cf-worker-app"`)
    expect(wrangler).toContain(`"main": "src/app.ts"`)
    expect(wrangler).not.toContain("nodejs_compat")

    const barrel = await readFile(join(dir, "src/hyper/core/platform.ts"), "utf8")
    expect(barrel).toContain(`export * from "./platform/web.ts"`)

    // Bundle the copied-in Worker like Wrangler/esbuild (target: browser, zero node:* imports).
    const built = await Bun.build({
      entrypoints: [join(dir, "src/app.ts")],
      target: "browser",
      format: "esm",
      metafile: true,
    })
    expect(built.success).toBe(true)
    const inputs = Object.keys(built.metafile!.inputs)
    expect(inputs.some((p) => p.endsWith("platform/web.ts"))).toBe(true)
    expect(inputs.some((p) => p.endsWith("platform/bun.ts"))).toBe(false)
    expect(inputs.some((p) => p.endsWith("platform/node.ts"))).toBe(false)
    expect(inputs.some((p) => p.endsWith("runtime/server.ts"))).toBe(false)
    expect(inputs.some((p) => p.startsWith("node:"))).toBe(false)

    const worker = (await import(join(dir, "src/app.ts"))) as {
      default: { fetch(req: Request, env: unknown, ctx: unknown): Promise<Response> }
    }
    const res = await worker.default.fetch(
      new Request("https://example.workers.dev/health"),
      {},
      { waitUntil() {} },
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  test("scaffolds a Node.js copy-in app wired to @hyper/core/node", async () => {
    const dir = join(root, "node-api-app")
    const code = await runInit(
      parseArgs([
        "init",
        "api",
        "--runtime",
        "node",
        "--dir",
        dir,
        "--offline",
        "--no-install",
        "--yes",
        "--quiet",
      ]),
    )
    expect(code).toBe(0)

    const cfg = JSON.parse(await readFile(join(dir, "hyper.config.json"), "utf8")) as {
      runtime?: string
    }
    expect(cfg.runtime).toBe("node")

    const barrel = await readFile(join(dir, "src/hyper/core/platform.ts"), "utf8")
    expect(barrel).toContain(`export * from "./platform/node.ts"`)

    const serverSrc = await readFile(join(dir, "src/server.ts"), "utf8")
    expect(serverSrc).toContain(`@hyper/core/node`)
  })

  test("rejects incompatible template+runtime or unknown runtime", async () => {
    expect(
      await runInit(
        parseArgs([
          "init",
          "react",
          "--runtime",
          "cloudflare",
          "--dir",
          join(root, "bad-react"),
          "--no-install",
          "--yes",
          "--quiet",
        ]),
      ),
    ).toBe(2)
    expect(
      await runInit(
        parseArgs([
          "init",
          "minimal",
          "--runtime",
          "deno",
          "--dir",
          join(root, "bad-deno"),
          "--no-install",
          "--yes",
          "--quiet",
        ]),
      ),
    ).toBe(2)
  })
})
