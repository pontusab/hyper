#!/usr/bin/env bun
/**
 * Hyper Head-to-Head Benchmark Suite (JIT + Bun 1.5 AOT)
 *
 * Compares:
 *   1. Raw `Bun.serve()`       — native ceiling
 *   2. Hyper                   — default security (1MB body cap, proto/depth guards, Server stripped)
 *   3. Hono                    — installed in isolated temp dir (zero repo deps)
 *   4. Elysia                  — installed in isolated temp dir (zero repo deps)
 *
 * Across 8 real HTTP/1.1 keep-alive scenarios:
 *   - GET /static              (prebaked static JSON)
 *   - GET /text                (dynamic plaintext)
 *   - GET /json                (dynamic JSON object)
 *   - GET /items               (200-object JSON array)
 *   - GET /users/42/posts/99   (multi-param route extraction)
 *   - POST /echo               (JSON body parse + validation + JSON response)
 *   - GET /mw                  (2-layer middleware + JSON)
 *   - GET /derive              (per-request derived context + JSON)
 *
 * For BOTH:
 *   - JIT (`bun run`)
 *   - AOT (`bun compile --trim`) — also measures cold start ms, peak RSS MiB, binary size MB.
 */

import { mkdir, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const WORKSPACE = resolve(import.meta.dir, "..")
const CORE_INDEX = resolve(WORKSPACE, "packages/core/src/index.ts")
const BENCH_ROOT = join(tmpdir(), "hyper-bench-suite-v15")
const DEPS_DIR = join(BENCH_ROOT, "deps")
const APPS_DIR = join(BENCH_ROOT, "apps")
const BINS_DIR = join(BENCH_ROOT, "bins")

const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY ?? 64)
const PIPELINE = Number(process.env.BENCH_PIPELINE ?? 1)
const DURATION_MS = Number(process.env.BENCH_DURATION_MS ?? 1500)
const WARMUP_MS = Number(process.env.BENCH_WARMUP_MS ?? 400)
const SKIP_AOT = process.env.BENCH_SKIP_AOT === "1"

interface Scenario {
  readonly id: string
  readonly label: string
  readonly rawRequest: string
}

const POST_BODY = JSON.stringify({ id: 42, title: "Hello Hyper", tags: ["bun", "aot", "fast"] })
const SCENARIOS: readonly Scenario[] = [
  {
    id: "static",
    label: "GET /static",
    rawRequest: "GET /static HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n",
  },
  {
    id: "text",
    label: "GET /text",
    rawRequest: "GET /text HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n",
  },
  {
    id: "json",
    label: "GET /json",
    rawRequest: "GET /json HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n",
  },
  {
    id: "items",
    label: "GET /items (200)",
    rawRequest: "GET /items HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n",
  },
  {
    id: "params",
    label: "GET /users/:id/posts/:postId",
    rawRequest:
      "GET /users/42/posts/99 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n",
  },
  {
    id: "post",
    label: "POST /echo (JSON)",
    rawRequest: `POST /echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(POST_BODY)}\r\nConnection: keep-alive\r\n\r\n${POST_BODY}`,
  },
  {
    id: "mw",
    label: "GET /mw (2-layer)",
    rawRequest: "GET /mw HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n",
  },
  {
    id: "derive",
    label: "GET /derive",
    rawRequest:
      "GET /derive HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Req-Id: req-123\r\nConnection: keep-alive\r\n\r\n",
  },
]

// 1. Setup isolated Hono + Elysia deps

async function ensureDeps(): Promise<void> {
  await mkdir(DEPS_DIR, { recursive: true })
  await mkdir(APPS_DIR, { recursive: true })
  await mkdir(BINS_DIR, { recursive: true })

  const pkgPath = join(DEPS_DIR, "package.json")
  const hasHono = await exists(join(DEPS_DIR, "node_modules/hono/package.json"))
  const hasElysia = await exists(join(DEPS_DIR, "node_modules/elysia/package.json"))
  if (!hasHono || !hasElysia) {
    console.log("Installing Hono & Elysia into isolated temp benchmark dir...")
    await writeFile(
      pkgPath,
      JSON.stringify({
        name: "hyper-bench-deps",
        private: true,
        dependencies: {
          hono: "5.0.5",
          elysia: "1.4.34",
        },
      }),
    )
    const proc = Bun.spawn(["bun", "install", "--no-progress"], {
      cwd: DEPS_DIR,
      stdout: "pipe",
      stderr: "pipe",
    })
    const code = await proc.exited
    if (code !== 0) {
      throw new Error(`bun install failed: ${await new Response(proc.stderr).text()}`)
    }
  }

  const elysiaV2Dir = join(DEPS_DIR, "elysia-v2")
  if (!(await exists(join(elysiaV2Dir, "node_modules/elysia/package.json")))) {
    console.log("Installing Elysia v2 RC (2.0.0-rc.13) into isolated temp dir...")
    await mkdir(elysiaV2Dir, { recursive: true })
    await writeFile(
      join(elysiaV2Dir, "package.json"),
      JSON.stringify({
        name: "hyper-bench-elysia-v2",
        private: true,
        dependencies: { elysia: "2.0.0-rc.13" },
      }),
    )
    const proc = Bun.spawn(["bun", "install", "--no-progress"], {
      cwd: elysiaV2Dir,
      stdout: "pipe",
      stderr: "pipe",
    })
    if ((await proc.exited) !== 0) {
      throw new Error(`bun install elysia@rc failed: ${await new Response(proc.stderr).text()}`)
    }
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

// 2. Generate equivalent server apps for every competitor

const ITEMS_CODE = `
const ITEMS = Array.from({ length: 200 }, (_, i) => ({
  id: i + 1,
  name: "item-" + (i + 1),
  active: (i & 1) === 0,
  score: i * 1.5,
}))
function validateEcho(b: unknown): { id: number; title: string; tags: string[] } {
  if (typeof b !== "object" || b === null) throw new Error("invalid")
  const o = b as Record<string, unknown>
  if (typeof o.id !== "number" || typeof o.title !== "string" || !Array.isArray(o.tags)) {
    throw new Error("invalid")
  }
  return { id: o.id, title: o.title, tags: o.tags as string[] }
}
`

interface AppSpec {
  readonly id: string
  readonly name: string
  readonly file: string
  readonly elysiaV2Dir?: string
}

async function generateApps(): Promise<AppSpec[]> {
  const honoImport = join(DEPS_DIR, "node_modules/hono/dist/index.js")
  const elysiaImport = join(DEPS_DIR, "node_modules/elysia/dist/bun/index.js")
  const elysiaEntry = (await exists(elysiaImport))
    ? elysiaImport
    : join(DEPS_DIR, "node_modules/elysia/dist/index.js")

  const rawCode = `
${ITEMS_CODE}
const PORT = Number(process.env.PORT ?? 0)
const STATIC_RES = Response.json({ ok: true, mode: "static" })
const TEXT_INIT = { headers: new Headers({ "content-type": "text/plain; charset=utf-8" }) }
const JSON_INIT = { headers: new Headers({ "content-type": "application/json; charset=utf-8" }) }
const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  routes: {
    "/static": STATIC_RES,
    "/text": () => new Response("Hello, World!", TEXT_INIT),
    "/json": () => new Response(JSON.stringify({ message: "Hello, World!" }), JSON_INIT),
    "/items": () => new Response(JSON.stringify(ITEMS), JSON_INIT),
    "/users/:id/posts/:postId": (req) =>
      new Response(JSON.stringify({ id: req.params.id, postId: req.params.postId }), JSON_INIT),
    "/echo": async (req) => {
      const data = validateEcho(await req.json())
      return new Response(JSON.stringify({ ok: true, data }), JSON_INIT)
    },
    "/mw": () => {
      let tag = 0
      tag += 1
      tag += 2
      return new Response(JSON.stringify({ ok: true, tag }), JSON_INIT)
    },
    "/derive": (req) =>
      new Response(JSON.stringify({ ok: true, reqId: req.headers.get("x-req-id") ?? "anon" }), JSON_INIT),
  },
  fetch: () => new Response("Not Found", { status: 404 }),
})
console.log("READY:" + server.port)
`

  const hyperCode = `
import { app, route, type Middleware } from ${JSON.stringify(CORE_INDEX)}
${ITEMS_CODE}
const PORT = Number(process.env.PORT ?? 0)

const echoSchema = {
  "~standard": {
    version: 1 as const,
    vendor: "bench",
    validate(value: unknown) {
      try {
        return { value: validateEcho(value) }
      } catch {
        return { issues: [{ message: "invalid body" }] }
      }
    },
  },
}

const mw1: Middleware = ({ next }) => next()
const mw2: Middleware = ({ next }) => next()

const api = app({
  routes: [
    route.get("/static").staticResponse(Response.json({ ok: true, mode: "static" })),
    route.get("/text").handle(() => "Hello, World!"),
    route.get("/json").handle(() => ({ message: "Hello, World!" })),
    route.get("/items").handle(() => ITEMS),
    route.get("/users/:id/posts/:postId").handle(({ params }) => ({ id: params.id, postId: params.postId })),
    route.post("/echo").body(echoSchema).handle(({ body }) => ({ ok: true, data: body })),
    route.get("/mw").use(mw1).use(mw2).handle(() => ({ ok: true, tag: 3 })),
    route
      .get("/derive")
      .derive(({ req }) => ({ reqId: req.headers.get("x-req-id") ?? "anon" }))
      .handle(({ ctx }) => ({ ok: true, reqId: ctx.reqId })),
  ],
})

const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  routes: api.routes,
  fetch: api.fetch,
})
console.log("READY:" + server.port)
`

  const honoCode = `
import { Hono } from ${JSON.stringify(honoImport)}
${ITEMS_CODE}
const PORT = Number(process.env.PORT ?? 0)
const STATIC_RES = Response.json({ ok: true, mode: "static" })
const h = new Hono<{ Variables: { reqId: string } }>()
h.get("/static", () => STATIC_RES.clone())
h.get("/text", (c) => c.text("Hello, World!"))
h.get("/json", (c) => c.json({ message: "Hello, World!" }))
h.get("/items", (c) => c.json(ITEMS))
h.get("/users/:id/posts/:postId", (c) => c.json({ id: c.req.param("id"), postId: c.req.param("postId") }))
h.post("/echo", async (c) => {
  const data = validateEcho(await c.req.json())
  return c.json({ ok: true, data })
})
h.use("/mw", async (_c, next) => { await next() })
h.use("/mw", async (_c, next) => { await next() })
h.get("/mw", (c) => c.json({ ok: true, tag: 3 }))
h.use("/derive", async (c, next) => {
  c.set("reqId", c.req.header("x-req-id") ?? "anon")
  await next()
})
h.get("/derive", (c) => c.json({ ok: true, reqId: c.get("reqId") }))

const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  fetch: h.fetch,
})
console.log("READY:" + server.port)
`

  const elysiaCode = `
import { Elysia } from ${JSON.stringify(elysiaEntry)}
${ITEMS_CODE}
const PORT = Number(process.env.PORT ?? 0)
const e = new Elysia()
  .get("/static", { ok: true, mode: "static" })
  .get("/text", () => "Hello, World!")
  .get("/json", () => ({ message: "Hello, World!" }))
  .get("/items", () => ITEMS)
  .get("/users/:id/posts/:postId", ({ params }) => ({ id: params.id, postId: params.postId }))
  .post("/echo", ({ body }) => ({ ok: true, data: validateEcho(body) }))
  .get("/mw", () => ({ ok: true, tag: 3 }), {
    beforeHandle: [() => {}, () => {}],
  })
  .group("/derive", (app) =>
    app
      .derive(({ request }) => ({ reqId: request.headers.get("x-req-id") ?? "anon" }))
      .get("", ({ reqId }) => ({ ok: true, reqId })),
  )

e.listen({ port: PORT, hostname: "127.0.0.1" })
console.log("READY:" + e.server!.port)
`

  const elysiaV2Dir = join(DEPS_DIR, "elysia-v2")
  const elysiaV2File = join(elysiaV2Dir, "elysia-v2.ts")
  const elysiaV2Code = `
import { Elysia } from "elysia"
${ITEMS_CODE}
const PORT = Number(process.env.PORT ?? 0)
export const app = new Elysia()
  .get("/static", { ok: true, mode: "static" })
  .get("/text", () => "Hello, World!")
  .get("/json", () => ({ message: "Hello, World!" }))
  .get("/items", () => ITEMS)
  .get("/users/:id/posts/:postId", ({ params }) => ({ id: params.id, postId: params.postId }))
  .post("/echo", ({ body }) => ({ ok: true, data: validateEcho(body) }))
  .get("/mw", { beforeHandle: [() => {}, () => {}] }, () => ({ ok: true, tag: 3 }))
  .group("/derive", (app) =>
    app
      .derive(({ request }) => ({ reqId: request.headers.get("x-req-id") ?? "anon" }))
      .get("", ({ reqId }) => ({ ok: true, reqId })),
  )

// The AOT plugin imports this module at build time.
if (import.meta.main) {
  app.listen({ port: PORT, hostname: "127.0.0.1" })
  console.log("READY:" + app.server!.port)
}
`
  await writeFile(elysiaV2File, elysiaV2Code)

  const specs = [
    { id: "raw-bun", name: "Raw Bun.serve", code: rawCode },
    { id: "hyper", name: "Hyper", code: hyperCode },
    { id: "hono", name: "Hono", code: honoCode },
    { id: "elysia", name: "Elysia", code: elysiaCode },
  ]

  const out: AppSpec[] = []
  for (const s of specs) {
    const file = join(APPS_DIR, `${s.id}.ts`)
    await writeFile(file, s.code)
    out.push({ id: s.id, name: s.name, file })
  }
  out.push({ id: "elysia-v2", name: "Elysia v2 RC", file: elysiaV2File, elysiaV2Dir })
  return out
}

// 3. Raw TCP keep-alive pipelined HTTP/1.1 load generator (Bun.connect)

interface LoadResult {
  readonly rps: number
  readonly p50Us: number
  readonly p95Us: number
  readonly p99Us: number
  readonly count: number
}

// ASCII byte signature for "content-length:" (lowercased)
const CL_BYTES = new TextEncoder().encode("content-length:")

/**
 * Find the end byte index of one complete HTTP/1.1 response starting at
 * `start` within `data[0..end]`, or -1 if incomplete.
 * Zero TextDecoder, zero regex, zero string allocation.
 */
function findResponseEnd(data: Uint8Array, start: number, end: number): number {
  // 1. Scan for \r\n\r\n
  let headerEnd = -1
  for (let i = start; i + 3 < end; i++) {
    if (data[i] === 13 && data[i + 1] === 10 && data[i + 2] === 13 && data[i + 3] === 10) {
      headerEnd = i
      break
    }
  }
  if (headerEnd === -1) return -1

  // 2. Scan header bytes for "content-length:" (case-insensitive)
  let contentLen = -1
  const clLen = CL_BYTES.length
  for (let i = start; i + clLen < headerEnd; i++) {
    if (i > start && data[i - 1] !== 10) continue // must be at start of header line
    let match = true
    for (let k = 0; k < clLen; k++) {
      if ((data[i + k]! | 32) !== CL_BYTES[k]!) {
        match = false
        break
      }
    }
    if (match) {
      let p = i + clLen
      while (p < headerEnd && (data[p] === 32 || data[p] === 9)) p++
      let n = 0
      while (p < headerEnd) {
        const c = data[p]!
        if (c >= 48 && c <= 57) {
          n = n * 10 + (c - 48)
          p++
        } else {
          break
        }
      }
      contentLen = n
      break
    }
  }

  const bodyStart = headerEnd + 4
  if (contentLen >= 0) {
    const msgEnd = bodyStart + contentLen
    return msgEnd <= end ? msgEnd : -1
  }

  // Fallback for Transfer-Encoding: chunked (scan for terminating "0\r\n\r\n")
  for (let i = bodyStart; i + 4 < end; i++) {
    if (
      data[i] === 48 &&
      data[i + 1] === 13 &&
      data[i + 2] === 10 &&
      data[i + 3] === 13 &&
      data[i + 4] === 10
    ) {
      return i + 5
    }
  }
  return -1
}

/**
 * Fast zero-allocation HTTP/1.1 keep-alive load generator over `Bun.connect`.
 * Uses a hard deadline timer so stalled sockets can never hang the suite.
 */
async function runHttpLoad(
  port: number,
  rawRequest: string,
  durationMs: number,
  concurrency: number,
  pipeline: number,
): Promise<LoadResult> {
  const reqBytes = new TextEncoder().encode(rawRequest)
  const batchBytes = new Uint8Array(reqBytes.length * pipeline)
  for (let i = 0; i < pipeline; i++) batchBytes.set(reqBytes, i * reqBytes.length)

  const latencies: number[] = []
  let totalCompleted = 0
  let totalBatches = 0
  let firstError: Error | null = null
  let running = true
  const startWall = performance.now()
  const deadline = startWall + durationMs
  const openSockets = new Set<import("bun").Socket<undefined>>()

  const hardStop = setTimeout(() => {
    running = false
    for (const s of openSockets) {
      try {
        s.end()
      } catch {
        // ignore
      }
    }
  }, durationMs + 500)

  const worker = async (): Promise<void> => {
    return new Promise<void>((resolveWorker) => {
      let leftover: Uint8Array | null = null
      let inFlight = 0
      let batchStart = performance.now()
      let sock: import("bun").Socket<undefined> | null = null
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        if (sock) openSockets.delete(sock)
        resolveWorker()
      }

      const sendBatch = () => {
        if (!running || !sock) {
          if (sock) {
            try {
              sock.end()
            } catch {
              // ignore
            }
          }
          finish()
          return
        }
        if (performance.now() >= deadline) {
          running = false
          try {
            sock.end()
          } catch {
            // ignore
          }
          finish()
          return
        }
        batchStart = performance.now()
        inFlight = pipeline
        sock.write(batchBytes)
      }

      const onData = (chunk: Uint8Array) => {
        let data: Uint8Array
        if (leftover === null) {
          data = chunk
        } else {
          data = new Uint8Array(leftover.length + chunk.length)
          data.set(leftover, 0)
          data.set(chunk, leftover.length)
          leftover = null
        }

        let offset = 0
        const len = data.length
        while (offset < len) {
          const msgEnd = findResponseEnd(data, offset, len)
          if (msgEnd === -1) break
          if (
            msgEnd - offset < 12 ||
            data[offset + 9] !== 50 ||
            data[offset + 10] !== 48 ||
            data[offset + 11] !== 48
          ) {
            firstError ??= new Error(`bench-suite invalid response status (expected HTTP 200)`)
            running = false
            try {
              sock?.end()
            } catch {
              // ignore
            }
            finish()
            return
          }
          offset = msgEnd
          inFlight--
          totalCompleted++
        }

        if (offset < len) {
          leftover = data.slice(offset)
        }

        if (inFlight <= 0) {
          const perReqUs = ((performance.now() - batchStart) * 1000) / pipeline
          totalBatches++
          if (latencies.length < 40_000) {
            latencies.push(perReqUs)
          } else {
            const idx = Math.floor(Math.random() * totalBatches)
            if (idx < 40_000) latencies[idx] = perReqUs
          }
          sendBatch()
        }
      }

      Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          open(s) {
            sock = s
            openSockets.add(s)
            sendBatch()
          },
          data(_s, chunk) {
            onData(chunk)
          },
          close() {
            finish()
          },
          error() {
            finish()
          },
        },
      }).catch(finish)
    })
  }

  const workers: Promise<void>[] = []
  for (let i = 0; i < concurrency; i++) workers.push(worker())
  await Promise.all(workers)
  clearTimeout(hardStop)
  if (firstError !== null) throw firstError

  const elapsedSec = (performance.now() - startWall) / 1000
  latencies.sort((a, b) => a - b)
  const pct = (p: number) =>
    latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] ?? 0
  return {
    rps: Math.round(totalCompleted / elapsedSec),
    p50Us: Math.round(pct(0.5) * 10) / 10,
    p95Us: Math.round(pct(0.95) * 10) / 10,
    p99Us: Math.round(pct(0.99) * 10) / 10,
    count: totalCompleted,
  }
}

// 4. Process spawning, cold-start measurement, RSS sampling, AOT build

interface ServerRun {
  readonly cmd: string[]
  readonly binarySizeMb?: number
}

interface BenchRow {
  readonly id: string
  readonly name: string
  readonly mode: "JIT" | "AOT"
  readonly coldStartMs: number
  readonly rssMib: number
  readonly binarySizeMb: number | null
  readonly results: Record<string, LoadResult>
}

async function sampleRssMib(pid: number): Promise<number> {
  const proc = Bun.spawn(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe" })
  const txt = (await new Response(proc.stdout).text()).trim()
  await proc.exited
  const kb = Number.parseInt(txt, 10)
  return Number.isFinite(kb) ? Math.round((kb / 1024) * 10) / 10 : 0
}

async function benchmarkServer(
  id: string,
  name: string,
  mode: "JIT" | "AOT",
  run: ServerRun,
): Promise<BenchRow> {
  const tSpawn = performance.now()
  const proc = Bun.spawn(run.cmd, {
    env: { ...process.env, NODE_ENV: "production", PORT: "0" },
    stdout: "pipe",
    stderr: "pipe",
  })

  // Wait for READY:<port>
  const reader = proc.stdout.getReader()
  const dec = new TextDecoder()
  let outBuf = ""
  let port = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    outBuf += dec.decode(value)
    const m = /READY:(\d+)/.exec(outBuf)
    if (m) {
      port = Number.parseInt(m[1]!, 10)
      break
    }
  }
  reader.releaseLock()

  if (!port) {
    const stderr = await new Response(proc.stderr).text()
    proc.kill()
    throw new Error(`${name} (${mode}) failed to start:\n${stderr}`)
  }

  // First real HTTP 200 completes cold start measurement
  const firstRes = await fetch(`http://127.0.0.1:${port}/json`)
  await firstRes.text()
  const coldStartMs = Math.round((performance.now() - tSpawn) * 10) / 10

  // Verify every scenario returns HTTP 200 before benchmarking
  for (const s of SCENARIOS) {
    const path = s.rawRequest.split(" ")[1]!
    const method = s.rawRequest.split(" ")[0]!
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      ...(method === "POST"
        ? { headers: { "content-type": "application/json" }, body: POST_BODY }
        : {}),
    })
    if (r.status !== 200) {
      proc.kill()
      throw new Error(`${name} (${mode}) ${s.label} returned status ${r.status}: ${await r.text()}`)
    }
  }

  const results: Record<string, LoadResult> = {}
  let peakRss = 0

  for (const s of SCENARIOS) {
    await runHttpLoad(port, s.rawRequest, WARMUP_MS, CONCURRENCY, PIPELINE)
    const res = await runHttpLoad(port, s.rawRequest, DURATION_MS, CONCURRENCY, PIPELINE)
    results[s.id] = res
    const rss = await sampleRssMib(proc.pid)
    if (rss > peakRss) peakRss = rss
  }

  proc.kill()
  await proc.exited

  return {
    id,
    name,
    mode,
    coldStartMs,
    rssMib: peakRss,
    binarySizeMb: run.binarySizeMb ?? null,
    results,
  }
}

async function compileAot(spec: AppSpec): Promise<{ bin: string; sizeMb: number } | null> {
  const { id, file, elysiaV2Dir } = spec
  const bin = join(BINS_DIR, id)
  if (elysiaV2Dir !== undefined) {
    const buildScript = join(elysiaV2Dir, "build.ts")
    await writeFile(
      buildScript,
      `
import { aot } from "elysia/plugin/aot/bun"
const res = await Bun.build({
  entrypoints: [${JSON.stringify(file)}],
  compile: { outfile: ${JSON.stringify(bin)}, aot: true, trim: true },
  minify: { whitespace: true, syntax: true },
  target: "bun",
  plugins: [aot(${JSON.stringify(file)}, { target: "bun" })],
})
if (!res.success) {
  for (const log of res.logs) console.error(log)
  process.exit(1)
}
process.exit(0)
`,
    )
    const proc = Bun.spawn(["bun", "run", buildScript], {
      cwd: elysiaV2Dir,
      stdout: "pipe",
      stderr: "pipe",
    })
    const code = await proc.exited
    if (code !== 0) {
      const err = await new Response(proc.stderr).text()
      console.warn(`  [skip AOT] ${id}: ${err.trim().split("\n")[0]}`)
      return null
    }
    const s = await stat(bin)
    return { bin, sizeMb: Math.round((s.size / (1024 * 1024)) * 10) / 10 }
  }
  const proc = Bun.spawn(
    [
      "bun",
      "compile",
      "--production",
      "--trim",
      `--tsconfig-override=${resolve(WORKSPACE, "tsconfig.base.json")}`,
      `--outfile=${bin}`,
      file,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const code = await proc.exited
  if (code !== 0) {
    const err = await new Response(proc.stderr).text()
    console.warn(`  [skip AOT] ${id}: ${err.trim().split("\n")[0]}`)
    return null
  }
  const s = await stat(bin)
  return { bin, sizeMb: Math.round((s.size / (1024 * 1024)) * 10) / 10 }
}

// 5. Report printing

function fmtRps(n: number): string {
  return `${Math.round(n / 1000).toLocaleString()}k`
}

function printTable(title: string, rows: readonly BenchRow[], showBin = false): void {
  console.log(`\n=== ${title} ===`)
  const header = [
    "Framework".padEnd(18),
    ...(showBin ? ["Bin(MB)".padStart(8)] : []),
    "Cold(ms)".padStart(9),
    "RSS(MiB)".padStart(9),
    ...SCENARIOS.map((s) => s.id.padStart(10)),
  ].join(" | ")
  console.log(header)
  console.log("-".repeat(header.length))
  for (const r of rows) {
    const cols = [
      r.name.padEnd(18),
      ...(showBin ? [(r.binarySizeMb !== null ? r.binarySizeMb.toFixed(1) : "-").padStart(8)] : []),
      r.coldStartMs.toFixed(1).padStart(9),
      r.rssMib.toFixed(1).padStart(9),
      ...SCENARIOS.map((s) => fmtRps(r.results[s.id]?.rps ?? 0).padStart(10)),
    ]
    console.log(cols.join(" | "))
  }
}

async function main(): Promise<void> {
  console.log(
    `Hyper Benchmark Suite — Bun ${Bun.version} (${process.platform}/${process.arch}) | c=${CONCURRENCY} p=${PIPELINE} d=${DURATION_MS}ms`,
  )
  await ensureDeps()
  const apps = await generateApps()

  const jitRows: BenchRow[] = []
  for (const a of apps) {
    process.stdout.write(`Benchmarking [JIT] ${a.name}... `)
    const row = await benchmarkServer(a.id, a.name, "JIT", { cmd: ["bun", "run", a.file] })
    jitRows.push(row)
    console.log(`done (json=${fmtRps(row.results.json!.rps)} req/s, cold=${row.coldStartMs}ms)`)
  }
  printTable("JIT (bun run) — Throughput (req/s)", jitRows)

  const aotRows: BenchRow[] = []
  if (!SKIP_AOT) {
    console.log("\nCompiling AOT binaries (`bun compile --production --trim`)...")
    for (const a of apps) {
      const built = await compileAot(a)
      if (!built) continue
      // Warm once so macOS's ad-hoc signature scan doesn't skew steady-state coldStartMs.
      const warm = Bun.spawn([built.bin], {
        env: { ...process.env, NODE_ENV: "production", PORT: "0" },
        stdout: "pipe",
        stderr: "ignore",
      })
      const r = warm.stdout.getReader()
      await r.read()
      r.releaseLock()
      warm.kill()
      await warm.exited

      process.stdout.write(`Benchmarking [AOT] ${a.name} (${built.sizeMb} MB)... `)
      const row = await benchmarkServer(a.id, a.name, "AOT", {
        cmd: [built.bin],
        binarySizeMb: built.sizeMb,
      })
      aotRows.push(row)
      console.log(`done (json=${fmtRps(row.results.json!.rps)} req/s, cold=${row.coldStartMs}ms)`)
    }
    printTable("AOT (bun compile --trim) — Throughput (req/s)", aotRows, true)
  }

  // Save full machine-readable JSON report
  const outDir = resolve(WORKSPACE, "bench-reports")
  await mkdir(outDir, { recursive: true })
  const outFile = join(outDir, "suite.json")
  await writeFile(
    outFile,
    JSON.stringify(
      {
        bun: Bun.version,
        platform: `${process.platform}/${process.arch}`,
        concurrency: CONCURRENCY,
        pipeline: PIPELINE,
        durationMs: DURATION_MS,
        jit: jitRows,
        aot: aotRows,
      },
      null,
      2,
    ),
  )
  console.log(`\nSaved full JSON report -> ${outFile}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
