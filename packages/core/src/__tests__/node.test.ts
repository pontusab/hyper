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
import { Hyper, clientIp, defineEnv, noContent, sse, text, timingSafeEqualStr, useEnv } from "@hyper/core"
import { node } from "@hyper/core/node"
import { createServer } from "node:http"
import { connect } from "node:net"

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
  .post("/raw", { rawBody: true }, async ({ req }) => ({
    bytes: Array.from(await req.bytes()),
    method: req.method,
    signature: req.headers.get("x-signature"),
    ip: clientIp(req),
    redirect: req.redirect,
  }))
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
  const headLength = rHead.headers.get("content-length")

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

  const rawInit = {
    method: "POST",
    headers: { "x-signature": "test" },
    body: new Uint8Array([0, 255, 42]),
  }
  const rRaw = await fetch(base + "/raw", rawInit)
  const rawJson = await rRaw.json()
  const rNative = await api.fetch(new Request(base + "/raw", { ...rawInit, redirect: "manual" }))
  const nativeJson = await rNative.json()
  const rRawTooBig = await fetch(base + "/raw", {
    method: "POST",
    body: new Blob([new Uint8Array(257)]).stream(),
    duplex: "half",
  })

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

  // Also test createListener standalone on a raw node:http Server, including
  // single-header fast path (headers: false) and middleware header mutation on NodeFastResponse.
  const bareApi = new Hyper({ security: { headers: false } })
    .get("/custom", () => ({ via: "listener" }))
    .get("/plain", () => "hello")
    .get("/admin", () => "SECRET_ADMIN")
    .get(
      "/mutated",
      {
        use: [
          async ({ next }) => {
            const res = (await next()) as Response
            res.headers.set("x-mutated", "yes")
            return res
          },
        ],
      },
      () => text("ok"),
    )
  const rawSrv = createServer(node.createListener(bareApi))
  await new Promise<void>((resolve) => rawSrv.listen(0, "127.0.0.1", () => resolve()))
  const rawPort = (rawSrv.address() as { port: number }).port
  const rCustom = await fetch("http://127.0.0.1:" + rawPort + "/custom")
  const customJson = await rCustom.json()
  const rPlain = await fetch("http://127.0.0.1:" + rawPort + "/plain")
  const plainText = await rPlain.text()
  const rMutated = await fetch("http://127.0.0.1:" + rawPort + "/mutated")
  const mutatedText = await rMutated.text()

  const sendRawHttp = (rawReq: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const sock = connect(rawPort, "127.0.0.1", () => sock.write(rawReq))
      const chunks: Buffer[] = []
      sock.on("data", (d) => chunks.push(d))
      sock.on("error", reject)
      sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    })

  // Malicious Host header containing path/query chars must fail closed with 400 (no /admin routing bypass).
  const badHostRaw = await sendRawHttp("GET /plain HTTP/1.1\\r\\nHost: evil.com/admin?\\r\\nConnection: close\\r\\n\\r\\n")
  // Valid IPv6 Host header with port must succeed.
  const ipv6HostRaw = await sendRawHttp("GET /plain HTTP/1.1\\r\\nHost: [::1]:3000\\r\\nConnection: close\\r\\n\\r\\n")

  await new Promise<void>((resolve) => rawSrv.close(() => resolve()))

  // Verify NodeFastResponse Web Standard Response parity via app.fetch()
  const fastText = await bareApi.fetch(new Request("http://local/plain"))
  const fastTextClone = fastText.clone()
  const fastTextIsResp = fastText instanceof Response
  const fastTextBefore = fastText.bodyUsed
  const fastTextVal = await fastText.text()
  const fastTextAfter = fastText.bodyUsed
  let fastDoubleReadThrew = false
  try {
    await fastText.text()
  } catch (err) {
    fastDoubleReadThrew = err instanceof TypeError
  }
  const fastBytes = Array.from(await fastTextClone.bytes())
  const fastJson = await bareApi.fetch(new Request("http://local/custom"))
  const fastJsonClone = fastJson.clone()
  const fastJsonVal = await fastJson.json()
  const fastBlobText = await (await fastJsonClone.blob()).text()

  // Graceful close must drain deferred tasks
  await srv.close(true)

  console.log(JSON.stringify({
    bunDefined: typeof (globalThis as { Bun?: unknown }).Bun !== "undefined",
    ping: [rPing.status, pingText, rPing.headers.get("content-length"), rPing.headers.get("x-content-type-options"), rPing.headers.get("server")],
    head: [rHead.status, headText, headLength],
    empty: rEmpty.status,
    user: [rUser.status, userJson, rUser.headers.get("content-length")],
    search: [rSearch.status, searchJson],
    meta: [rMeta.status, metaJson, metaCookies],
    echo: [rEcho.status, echoJson],
    raw: [rRaw.status, rawJson],
    native: [rNative.status, nativeJson],
    rawTooBig: rRawTooBig.status,
    proto: rProto.status,
    tooBig: rTooBig.status,
    form: [rForm.status, formJson],
    sse: [rSse.status, rSse.headers.get("content-type"), sseText.trim()],
    sseAborted,
    custom: [rCustom.status, customJson],
    plain: [rPlain.status, plainText, rPlain.headers.get("content-length")],
    mutated: [rMutated.status, mutatedText, rMutated.headers.get("x-mutated")],
    badHostStatus: badHostRaw.split("\\r\\n")[0],
    badHostLeakedAdmin: badHostRaw.includes("SECRET_ADMIN"),
    ipv6HostStatus: ipv6HostRaw.split("\\r\\n")[0],
    fastResponse: {
      isResp: fastTextIsResp,
      before: fastTextBefore,
      after: fastTextAfter,
      doubleReadThrew: fastDoubleReadThrew,
      text: fastTextVal,
      bytes: fastBytes,
      json: fastJsonVal,
      blobText: fastBlobText,
    },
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
      expect(res.head).toEqual([200, "", "4"])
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
      const raw = { bytes: [0, 255, 42], method: "POST", signature: "test" }
      expect(res.raw).toEqual([200, { ...raw, ip: "127.0.0.1", redirect: "follow" }])
      expect(res.native).toEqual([200, { ...raw, ip: null, redirect: "manual" }])
      expect(res.rawTooBig).toBe(413)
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
      expect(res.plain).toEqual([200, "hello", "5"])
      expect(res.mutated).toEqual([200, "ok", "yes"])
      expect(res.badHostStatus).toBe("HTTP/1.1 400 Bad Request")
      expect(res.badHostLeakedAdmin).toBe(false)
      expect(res.ipv6HostStatus).toBe("HTTP/1.1 200 OK")
      expect(res.fastResponse).toEqual({
        isResp: true,
        before: false,
        after: true,
        doubleReadThrew: true,
        text: "hello",
        bytes: [104, 101, 108, 108, 111],
        json: { via: "listener" },
        blobText: '{"via":"listener"}',
      })
      expect(res.deferredEvents).toEqual(["flushed"])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
