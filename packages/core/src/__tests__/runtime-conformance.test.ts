/**
 * Cross-runtime conformance matrix verifying identical behavior across:
 *   - Bun `app.fetch()` (JIT & `--aot`)
 *   - Bun `.listen()` / `Bun.serve` (JIT & `--aot`)
 *   - Node.js `app.fetch()`, `node.serve()`, and `node.createListener()` (real `node` process)
 *   - Cloudflare Workers `cloudflare.serve()` (compiled `workerd` bundle in V8 with no `Bun`/`process`/`Buffer`)
 */

import { describe, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { serve } from "../adapters/bun.ts"
import { buildConformanceApp, runConformanceSuite } from "./conformance-suite.ts"

const REQUIRE_NODE = Boolean(process.env.CI || process.env.HYPER_REQUIRE_NODE)

function resolveNodeBin(): string | null {
  const bin = Bun.which("node")
  if (!bin && REQUIRE_NODE) {
    throw new Error(
      "Node.js binary not found on PATH while CI / HYPER_REQUIRE_NODE is set. Refusing to silently skip Node conformance tests.",
    )
  }
  return bin
}

describe("Cross-runtime conformance suite", () => {
  test("Bun app.fetch() passes the full conformance matrix", async () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {})
    try {
      const handle = buildConformanceApp()
      await runConformanceSuite(
        handle,
        (path, init) =>
          Promise.resolve(handle.app.fetch(new Request(`http://127.0.0.1${path}`, init))),
        {
          expectedIp: null,
          supportsStreamedBody: true,
          isDirectFetch: true,
          drainDeferred: () => handle.app.close(true),
        },
      )
    } finally {
      errSpy.mockRestore()
    }
  })

  test("Bun .listen() (Bun.serve native + fallback routes) passes the full conformance matrix", async () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {})
    const handle = buildConformanceApp()
    const server = serve(handle.app.build(), { port: 0 })
    try {
      const base = `http://127.0.0.1:${server.port}`
      await runConformanceSuite(handle, (path, init) => fetch(`${base}${path}`, init), {
        expectedIp: "127.0.0.1",
        supportsStreamedBody: true,
        isDirectFetch: false,
        drainDeferred: async () => {
          await server.stop(true)
          await handle.app.close(true)
        },
      })
    } finally {
      await server.stop(true)
      errSpy.mockRestore()
    }
  })

  test("Real Node.js (app.fetch, node.serve, node.createListener) passes the full conformance matrix", async () => {
    const nodeBin = resolveNodeBin()
    if (!nodeBin) return

    const dir = await mkdtemp(join(import.meta.dir, "../../.tmp-conformance-node-"))
    try {
      const suitePath = join(import.meta.dir, "conformance-suite.ts")

      // 1. Verify standalone Node app.fetch() bundle excludes adapters/node.ts and Bun modules.
      const fetchOnlyEntry = join(dir, "node-fetch-only.ts")
      await writeFile(
        fetchOnlyEntry,
        `
import { buildConformanceApp, runConformanceSuite } from ${JSON.stringify(suitePath)}
const handle = buildConformanceApp()
const origErr = console.error
console.error = () => {}
try {
  await runConformanceSuite(
    handle,
    (path, init) => Promise.resolve(handle.app.fetch(new Request("http://127.0.0.1" + path, init))),
    {
      expectedIp: null,
      supportsStreamedBody: true,
      isDirectFetch: true,
      drainDeferred: () => handle.app.close(true),
    },
  )
} finally {
  console.error = origErr
}
console.log(JSON.stringify({ ok: true, bunDefined: typeof globalThis.Bun !== "undefined" }))
`,
      )

      const fetchOnlyBuild = await Bun.build({
        entrypoints: [fetchOnlyEntry],
        target: "node",
        conditions: ["node"],
        format: "esm",
        minify: true,
        metafile: true,
      })
      expect(fetchOnlyBuild.success).toBe(true)

      const fetchOnlyInputs = Object.keys(Object.values(fetchOnlyBuild.metafile.outputs)[0]!.inputs)
      expect(fetchOnlyInputs.some((f) => f.endsWith("platform/node.ts"))).toBe(true)
      expect(fetchOnlyInputs.some((f) => f.endsWith("adapters/node.ts"))).toBe(false)
      expect(fetchOnlyInputs.some((f) => f.endsWith("platform/bun.ts"))).toBe(false)
      expect(fetchOnlyInputs.some((f) => f.endsWith("runtime/server.ts"))).toBe(false)

      const fetchOnlyOut = join(dir, "node-fetch-only.mjs")
      await writeFile(fetchOnlyOut, await fetchOnlyBuild.outputs[0]!.text())
      const pFetchOnly = Bun.spawnSync([nodeBin, fetchOnlyOut], { stdout: "pipe", stderr: "pipe" })
      expect(pFetchOnly.exitCode, pFetchOnly.stderr.toString()).toBe(0)
      expect(JSON.parse(pFetchOnly.stdout.toString().trim())).toEqual({
        ok: true,
        bunDefined: false,
      })

      // 2. Verify live node.serve() AND raw node.createListener() over real HTTP sockets.
      const serveEntry = join(dir, "node-serve.ts")
      await writeFile(
        serveEntry,
        `
import { createServer } from "node:http"
import { Hyper } from "@hyper/core"
import { node } from "@hyper/core/node"
import { buildConformanceApp, runConformanceSuite } from ${JSON.stringify(suitePath)}

const origErr = console.error
console.error = () => {}
try {
  // 2a. node.serve()
  const handleServe = buildConformanceApp()
  const srv = await node.serve(handleServe.app, { port: 0, shutdownSignals: false })
  try {
    await runConformanceSuite(handleServe, (path, init) => fetch(srv.url + path, init), {
      expectedIp: "127.0.0.1",
      supportsStreamedBody: true,
      isDirectFetch: false,
      drainDeferred: () => srv.close(true),
    })
  } finally {
    await srv.close(false)
  }

  // 2b. node.createListener() on raw node:http Server
  const handleListener = buildConformanceApp()
  const rawSrv = createServer(node.createListener(handleListener.app))
  await new Promise<void>((resolve) => rawSrv.listen(0, "127.0.0.1", () => resolve()))
  const rawPort = (rawSrv.address() as { port: number }).port
  const rawBase = "http://127.0.0.1:" + rawPort
  try {
    await runConformanceSuite(handleListener, (path, init) => fetch(rawBase + path, init), {
      expectedIp: "127.0.0.1",
      supportsStreamedBody: true,
      isDirectFetch: false,
      drainDeferred: () => handleListener.app.close(true),
    })
  } finally {
    await new Promise<void>((resolve) => rawSrv.close(() => resolve()))
  }

  // 2c. Streaming rawBody receives first chunk before upload finishes and aborts req.signal on disconnect.
  let sawFirstChunkBeforeEnd = false
  let rawSignalAborted = false
  let releaseSecondChunk!: () => void
  const secondChunkGate = new Promise<void>((r) => { releaseSecondChunk = r })
  const streamApp = new Hyper().post("/stream-raw", { rawBody: true }, async ({ req }) => {
    req.signal.addEventListener("abort", () => { rawSignalAborted = true })
    const reader = req.body!.getReader()
    const first = await reader.read()
    if (!first.done && first.value.byteLength === 5) {
      sawFirstChunkBeforeEnd = true
      releaseSecondChunk()
    }
    const second = await reader.read()
    const end = await reader.read()
    return {
      first: first.value?.byteLength ?? 0,
      second: second.value?.byteLength ?? 0,
      done: end.done,
    }
  })
  const streamSrv = await node.serve(streamApp, { port: 0, shutdownSignals: false })
  try {
    const upload = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4, 5]))
        await secondChunkGate
        controller.enqueue(new Uint8Array([6, 7, 8]))
        controller.close()
      },
    })
    const res = await fetch(streamSrv.url + "/stream-raw", {
      method: "POST",
      body: upload,
      duplex: "half",
    } as RequestInit)
    const body = await res.json()
    if (!sawFirstChunkBeforeEnd || body.first !== 5 || body.second !== 3 || !body.done) {
      throw new Error("Incremental rawBody streaming failed: " + JSON.stringify({ sawFirstChunkBeforeEnd, body }))
    }

    // Abort mid-upload and verify req.signal fires.
    const ac = new AbortController()
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4, 5]))
      },
    })
    const pending = fetch(streamSrv.url + "/stream-raw", {
      method: "POST",
      body: stalled,
      duplex: "half",
      signal: ac.signal,
    } as RequestInit).catch(() => {})
    await new Promise((r) => setTimeout(r, 40))
    ac.abort()
    await pending
    await new Promise((r) => setTimeout(r, 40))
    if (!rawSignalAborted) {
      throw new Error("Expected req.signal to abort on client disconnect during rawBody upload")
    }
  } finally {
    await streamSrv.close(false)
  }
} finally {
  console.error = origErr
}
console.log(JSON.stringify({ ok: true, nodeVersion: process.version }))
`,
      )

      const serveBuild = await Bun.build({
        entrypoints: [serveEntry],
        target: "node",
        conditions: ["node"],
        format: "esm",
        minify: true,
      })
      expect(serveBuild.success).toBe(true)

      const serveOut = join(dir, "node-serve.mjs")
      await writeFile(serveOut, await serveBuild.outputs[0]!.text())
      const pServe = Bun.spawnSync([nodeBin, serveOut], { stdout: "pipe", stderr: "pipe" })
      expect(pServe.exitCode, pServe.stderr.toString()).toBe(0)
      const out = JSON.parse(pServe.stdout.toString().trim()) as { ok: boolean }
      expect(out.ok).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  test("Compiled Cloudflare Workers bundle (workerd / Web Standards, zero Bun/process/Buffer) passes the full conformance matrix", async () => {
    const nodeBin = resolveNodeBin()
    if (!nodeBin) return

    const dir = await mkdtemp(join(import.meta.dir, "../../.tmp-conformance-cf-"))
    try {
      const suitePath = join(import.meta.dir, "conformance-suite.ts")
      const cfEntry = join(dir, "cf-conformance.ts")
      await writeFile(
        cfEntry,
        `
import { Hyper, clientIp } from "@hyper/core"
import { cloudflare, getCloudflareContext } from "@hyper/core/cloudflare"
import { buildConformanceApp, runConformanceSuite } from ${JSON.stringify(suitePath)}

interface WorkerEnv {
  readonly TENANT: string
}

export async function runAll(): Promise<{ ok: true }> {
  const origErr = console.error
  console.error = () => {}
  try {
    // 1. Full shared conformance matrix wrapped in cloudflare.serve()
    const handle = buildConformanceApp()
    const worker = cloudflare.serve(handle.app)
    const waited: Promise<unknown>[] = []
    const execCtx = {
      waitUntil(p: Promise<unknown>) {
        waited.push(p)
      },
    }
    await runConformanceSuite(
      handle,
      (path, init) =>
        Promise.resolve(
          worker.fetch(new Request("https://edge.test" + path, init), { TENANT: "acme" }, execCtx),
        ),
      {
        expectedIp: "203.0.113.42",
        supportsStreamedBody: true,
        isDirectFetch: true,
        extraHeaders: { "cf-connecting-ip": "203.0.113.42" },
        drainDeferred: async () => {
          await Promise.all(waited)
        },
      },
    )

    // 2. Cloudflare-specific mount() + rawBody context preservation (with & without derive, frozen Request)
    for (const useDerive of [false, true]) {
      const mountedSub = new Hyper()
        .use(cloudflare<WorkerEnv>())
        .get("/get", ({ req, ctx, defer }) => {
          defer(() => Promise.resolve())
          return {
            tenant: ctx.env.TENANT,
            sameCtx: getCloudflareContext(req).ctx === ctx.executionCtx,
            ip: clientIp(req),
          }
        })
        .post("/post", { rawBody: true }, async ({ req, ctx, defer }) => {
          const text = await req.text()
          defer(() => Promise.resolve())
          return {
            text,
            tenant: ctx.env.TENANT,
            sameCtx: getCloudflareContext(req).ctx === ctx.executionCtx,
            ip: clientIp(req),
          }
        })

      const parent = new Hyper().use(cloudflare<WorkerEnv>())
      if (useDerive) parent.derive(() => ({}))
      parent.mount("/sub", mountedSub)

      const w = cloudflare.serve(parent)
      for (const freeze of [false, true]) {
        const wPromises: Promise<unknown>[] = []
        const ctxObj = { waitUntil: (p: Promise<unknown>) => { wPromises.push(p) } }

        const getReq = new Request("https://edge.test/sub/get", {
          headers: { "cf-connecting-ip": "203.0.113.9" },
        })
        if (freeze) Object.freeze(getReq)
        const rGet = await w.fetch(getReq, { TENANT: "t-get" }, ctxObj)
        if (rGet.status !== 200) throw new Error("mount GET failed: " + rGet.status)
        const getData = await rGet.json()
        if (getData.tenant !== "t-get" || !getData.sameCtx || getData.ip !== "203.0.113.9") {
          throw new Error("mount GET lost CF context: " + JSON.stringify(getData))
        }

        const postReq = new Request("https://edge.test/sub/post", {
          method: "POST",
          headers: { "cf-connecting-ip": "203.0.113.9" },
          body: "hello-cf-mount",
        })
        if (freeze) Object.freeze(postReq)
        const rPost = await w.fetch(postReq, { TENANT: "t-post" }, ctxObj)
        if (rPost.status !== 200) throw new Error("mount POST failed: " + rPost.status)
        const postData = await rPost.json()
        if (
          postData.text !== "hello-cf-mount" ||
          postData.tenant !== "t-post" ||
          !postData.sameCtx ||
          postData.ip !== "203.0.113.9"
        ) {
          throw new Error("mount POST lost CF context: " + JSON.stringify(postData))
        }

        if (wPromises.length !== 2) {
          throw new Error("Expected 2 waitUntil promises across mounted GET+POST, got " + wPromises.length)
        }
        await Promise.all(wPromises)
      }
    }
  } finally {
    console.error = origErr
  }
  return { ok: true }
}
`,
      )

      const built = await Bun.build({
        entrypoints: [cfEntry],
        target: "browser",
        conditions: ["workerd", "worker"],
        format: "esm",
        minify: true,
        metafile: true,
      })
      expect(built.success).toBe(true)
      const cfInputs = Object.keys(Object.values(built.metafile.outputs)[0]!.inputs)
      expect(cfInputs.some((f) => f.endsWith("platform/web.ts"))).toBe(true)
      expect(cfInputs.some((f) => f.endsWith("platform/bun.ts"))).toBe(false)
      expect(cfInputs.some((f) => f.endsWith("platform/node.ts"))).toBe(false)
      expect(cfInputs.some((f) => f.endsWith("runtime/server.ts"))).toBe(false)
      expect(cfInputs.some((f) => f.endsWith("runtime/bun-routes.ts"))).toBe(false)
      expect(cfInputs.some((f) => f.endsWith("runtime/pages.ts"))).toBe(false)
      const code = await built.outputs[0]!.text()
      expect(/\bBuffer\b/.test(code)).toBe(false)
      expect(/from\s*["']node:/.test(code)).toBe(false)

      const outPath = join(dir, "cf-conformance.mjs")
      await writeFile(outPath, code)

      const proc = Bun.spawnSync(
        [
          nodeBin,
          "-e",
          `
          const { runAll } = await import(${JSON.stringify(outPath)});
          if (typeof Bun !== "undefined") throw new Error("expected non-Bun V8 runtime");
          const savedProcess = globalThis.process;
          delete globalThis.process;
          let result;
          try {
            result = await runAll();
          } finally {
            globalThis.process = savedProcess;
          }
          console.log(JSON.stringify(result));
          `,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      expect(proc.exitCode, proc.stderr.toString()).toBe(0)
      expect(JSON.parse(proc.stdout.toString().trim())).toEqual({ ok: true })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
