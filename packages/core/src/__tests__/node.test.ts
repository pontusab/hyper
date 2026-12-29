import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

describe("@hyper/core/node (live Node.js runtime & adapter parity)", () => {
  test("runs end-to-end on real Node.js with zero Bun globals, sync response flushing, cookies, socket clientIp, defer drain, SSE, and defineEnv", async () => {
    const nodeBin = Bun.which("node")
    if (!nodeBin) return

    const dir = await mkdtemp(join(process.cwd(), "packages/core/.tmp-node-test-"))
    try {
      const entry = join(dir, "node-app.ts")
      await writeFile(
        entry,
        `
import { Hyper, clientIp, defineEnv, noContent, sse, timingSafeEqualStr, useEnv } from "@hyper/core"
import { node } from "@hyper/core/node"
import { createServer } from "node:http"

const envPlugin = defineEnv({
  "~standard": {
    version: 1,
    vendor: "test",
    validate(raw) {
      const r = raw as Record<string, string | undefined>
      return { value: { APP_MODE: r.APP_MODE ?? "node-test" } }
    },
  },
})

const deferredEvents: string[] = []
let sseAborted = false

const api = new Hyper({ security: { headers: true, bodyLimitBytes: 256 } })
  .use(envPlugin)
  .get("/ping", () => "pong")
  .get("/empty", () => noContent())
  .get("/users/:id", ({ params }) => ({ id: params.id }))
  .get("/search", ({ query }) => ({ q: query.q ?? "" }))
  .get("/meta", ({ cookies, defer, req }) => {
    const prev = cookies().get("seen")
    cookies().set("a", "1", { httpOnly: true })
    cookies().set("b", "2", { sameSite: "strict", path: "/meta" })
    defer(async () => {
      await new Promise((r) => setTimeout(r, 15))
      deferredEvents.push("flushed")
    })
    return {
      isRequest: req instanceof Request,
      prev,
      ip: clientIp(req),
      appMode: useEnv(envPlugin).APP_MODE,
      eq: timingSafeEqualStr("secret-123", "secret-123") && !timingSafeEqualStr("secret-123", "secret-124"),
    }
  })
  .post("/echo", ({ body }) => ({ echoed: body }))
  .post("/form", ({ body }) => ({ form: body }))
  .get("/sse", ({ req }) =>
    sse(
      (async function* () {
        yield { event: "tick", data: "1" }
        yield { event: "tick", data: "2" }
        if (req.signal.aborted) sseAborted = true
      })(),
      { keepAliveMs: 0 },
    ),
  )
  .get("/sse-abort", ({ req }) =>
    sse(
      (async function* () {
        req.signal.addEventListener("abort", () => {
          sseAborted = true
        })
        yield { event: "open", data: "ok" }
        await new Promise((r) => setTimeout(r, 2_000))
        yield { event: "never", data: "x" }
      })(),
      { keepAliveMs: 0 },
    ),
  )

const srv = await node.serve(api, { port: 0, shutdownSignals: false })
try {
  const base = srv.url

  const rPing = await fetch(base + "/ping")
  const pingText = await rPing.text()

  const rHead = await fetch(base + "/ping", { method: "HEAD" })
  const headText = await rHead.text()

  const rEmpty = await fetch(base + "/empty")

  const rUser = await fetch(base + "/users/42")
  const userJson = await rUser.json()

  const rSearch = await fetch(base + "/search?q=hyper")
  const searchJson = await rSearch.json()

  const rMeta = await fetch(base + "/meta", {
    headers: { cookie: "seen=prior", "x-forwarded-for": "198.51.100.77" },
  })
  const metaJson = await rMeta.json()
  const metaCookies = rMeta.headers.getSetCookie()

  const rEcho = await fetch(base + "/echo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hello: "node" }),
  })
  const echoJson = await rEcho.json()

  const rProto = await fetch(base + "/echo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"__proto__":{"polluted":true}}',
  })

  const rTooBig = await fetch(base + "/echo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pad: "x".repeat(400) }),
  })

  const rForm = await fetch(base + "/form", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "a=1&b=two",
  })
  const formJson = await rForm.json()

  const rSse = await fetch(base + "/sse")
  const sseText = await rSse.text()

  // Abort SSE early and confirm req.signal fires
  const ac = new AbortController()
  const rAbort = await fetch(base + "/sse-abort", { signal: ac.signal })
  const reader = rAbort.body!.getReader()
  await reader.read()
  ac.abort()
  await reader.cancel().catch(() => {})
  await new Promise((r) => setTimeout(r, 40))

  // Also test createListener standalone on a raw node:http Server
  const rawSrv = createServer(node.createListener(new Hyper().get("/custom", () => ({ via: "listener" }))))
  await new Promise<void>((resolve) => rawSrv.listen(0, "127.0.0.1", () => resolve()))
  const rawPort = (rawSrv.address() as { port: number }).port
  const rCustom = await fetch("http://127.0.0.1:" + rawPort + "/custom")
  const customJson = await rCustom.json()
  await new Promise<void>((resolve) => rawSrv.close(() => resolve()))

  // Graceful close must drain deferred tasks
  await srv.close(true)

  console.log(JSON.stringify({
    bunDefined: typeof (globalThis as { Bun?: unknown }).Bun !== "undefined",
    ping: [rPing.status, pingText, rPing.headers.get("content-length"), rPing.headers.get("x-content-type-options"), rPing.headers.get("server")],
    head: [rHead.status, headText],
    empty: rEmpty.status,
    user: [rUser.status, userJson, rUser.headers.get("content-length")],
    search: [rSearch.status, searchJson],
    meta: [rMeta.status, metaJson, metaCookies],
    echo: [rEcho.status, echoJson],
    proto: rProto.status,
    tooBig: rTooBig.status,
    form: [rForm.status, formJson],
    sse: [rSse.status, rSse.headers.get("content-type"), sseText.trim()],
    sseAborted,
    custom: [rCustom.status, customJson],
    deferredEvents,
  }))
} catch (err) {
  await srv.close(false)
  throw err
}
`,
      )

      const built = await Bun.build({
        entrypoints: [entry],
        target: "node",
        conditions: ["node"],
        format: "esm",
        minify: true,
        metafile: true,
      })
      expect(built.success).toBe(true)

      const metaInputs = Object.keys(Object.values(built.metafile.outputs)[0]!.inputs)
      expect(metaInputs.some((f) => f.endsWith("platform/node.ts"))).toBe(true)
      expect(metaInputs.some((f) => f.endsWith("platform/bun.ts"))).toBe(false)
      expect(metaInputs.some((f) => f.endsWith("runtime/pages.ts"))).toBe(false)
      expect(metaInputs.some((f) => f.endsWith("runtime/bun-routes.ts"))).toBe(false)
      expect(metaInputs.some((f) => f.endsWith("runtime/server.ts"))).toBe(false)

      const outFile = join(dir, "node-app.mjs")
      await writeFile(outFile, await built.outputs[0]!.text())

      const proc = Bun.spawnSync([nodeBin, outFile], {
        env: { ...process.env, APP_MODE: "node-prod" },
        stdout: "pipe",
        stderr: "pipe",
      })
      if (proc.exitCode !== 0) {
        throw new Error(`Node test failed:\n${proc.stderr.toString()}`)
      }
      const res = JSON.parse(proc.stdout.toString().trim()) as Record<string, unknown>

      expect(res.bunDefined).toBe(false)
      expect(res.ping).toEqual([200, "pong", "4", "nosniff", null])
      expect(res.head).toEqual([200, ""])
      expect(res.empty).toBe(204)
      expect(res.user).toEqual([200, { id: "42" }, "11"])
      expect(res.search).toEqual([200, { q: "hyper" }])
      expect(res.meta).toEqual([
        200,
        {
          isRequest: true,
          prev: "prior",
          ip: "127.0.0.1", // socket IP, ignores spoofed X-Forwarded-For
          appMode: "node-prod",
          eq: true,
        },
        ["a=1; Path=/; HttpOnly; SameSite=Lax", "b=2; Path=/meta; SameSite=Strict"],
      ])
      expect(res.echo).toEqual([200, { echoed: { hello: "node" } }])
      expect(res.proto).toBe(400)
      expect(res.tooBig).toBe(413)
      expect(res.form).toEqual([200, { form: { a: "1", b: "two" } }])
      expect(res.sse).toEqual([
        200,
        "text/event-stream",
        "event: tick\ndata: 1\n\nevent: tick\ndata: 2",
      ])
      expect(res.sseAborted).toBe(true)
      expect(res.custom).toEqual([200, { via: "listener" }])
      expect(res.deferredEvents).toEqual(["flushed"])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
