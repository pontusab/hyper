#!/usr/bin/env bun
/**
 * TechEmpower-compliant Framework Benchmark Suite (PlainText + JSON)
 *
 * Follows the official TechEmpower Framework Benchmarks (TFB) specification:
 *   1. PlainText (`GET /plaintext`)
 *      - Response: 200 OK, `text/plain`, body `"Hello, World!"` (13 bytes)
 *      - Load: 256 concurrent HTTP/1.1 keep-alive connections, pipeline depth 16
 *   2. JSON Serialization (`GET /json`)
 *      - Response: 200 OK, `application/json`, freshly serialized `{"message":"Hello, World!"}`
 *      - Load: 256 concurrent HTTP/1.1 keep-alive connections, pipeline depth 1
 *
 * Competitors (identical multi-worker process pool on the exact same machine):
 *   - Hyper   (Bun 1.5 AOT via `bun compile --production --trim`)
 *   - Elysia  (Bun 1.5)
 *   - Hono    (Bun 1.5)
 *   - Fastify (Node.js)
 *   - Koa     (Node.js)
 *   - Express (Node.js)
 *   - Nest    (Node.js, @nestjs/core + @nestjs/platform-express)
 *
 * Note on macOS vs Linux SO_REUSEPORT:
 *   On Linux, SO_REUSEPORT distributes connections across workers bound to one port.
 *   On macOS, the BSD kernel routes all SO_REUSEPORT connections to a single socket.
 *   To give EVERY framework identical multi-core scaling on both macOS and Linux,
 *   we spawn `SERVER_WORKERS` identical server processes (each bound to port `base + i`)
 *   and distribute the 256 connections evenly across the workers from `LOAD_WORKERS`
 *   parallel client processes.
 */

import { mkdir, stat, writeFile } from "node:fs/promises"
import { availableParallelism, cpus, tmpdir } from "node:os"
import { join, resolve } from "node:path"

// ---------------------------------------------------------------------------
// Load-generator child worker mode (self-invoked with TFB_LOAD_WORKER=1)
// ---------------------------------------------------------------------------

const CL_BYTES = new TextEncoder().encode("content-length:")

function findResponseEnd(data: Uint8Array, start: number, end: number): number {
  let headerEnd = -1
  for (let i = start; i + 3 < end; i++) {
    if (data[i] === 13 && data[i + 1] === 10 && data[i + 2] === 13 && data[i + 3] === 10) {
      headerEnd = i
      break
    }
  }
  if (headerEnd === -1) return -1

  let contentLen = -1
  const clLen = CL_BYTES.length
  for (let i = start; i + clLen < headerEnd; i++) {
    if (i > start && data[i - 1] !== 10) continue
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
  // Chunked fallback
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

async function runLoadWorker(): Promise<void> {
  const ports = (process.env.TFB_PORTS ?? "").split(",").map((s) => Number.parseInt(s, 10))
  const rawReq = process.env.TFB_RAW_REQ ?? ""
  const conns = Number.parseInt(process.env.TFB_CONNS ?? "64", 10)
  const pipeline = Number.parseInt(process.env.TFB_PIPELINE ?? "16", 10)
  const durationMs = Number.parseInt(process.env.TFB_DURATION_MS ?? "5000", 10)
  const warmupMs = Number.parseInt(process.env.TFB_WARMUP_MS ?? "1000", 10)

  const reqBytes = new TextEncoder().encode(rawReq)
  const batchBytes = new Uint8Array(reqBytes.length * pipeline)
  for (let i = 0; i < pipeline; i++) batchBytes.set(reqBytes, i * reqBytes.length)

  // Calibrate exact response byte length on a single probe request so the hot
  // TCP loop does zero per-response JS byte scanning (HTTP/1.1 Date headers
  // are fixed 29-char RFC 7231 strings, so /plaintext and /json frames are
  // exact constant size). Falls back to findResponseEnd if chunked.
  const expectedFrameBytes = await new Promise<number>((resolveProbe) => {
    let acc = new Uint8Array(0)
    Bun.connect({
      hostname: "127.0.0.1",
      port: ports[0]!,
      socket: {
        open(s) {
          s.write(reqBytes)
        },
        data(s, chunk) {
          const merged = new Uint8Array(acc.length + chunk.length)
          merged.set(acc, 0)
          merged.set(chunk, acc.length)
          acc = merged
          const end = findResponseEnd(acc, 0, acc.length)
          if (end > 0) {
            s.end()
            resolveProbe(end)
          }
        },
        error() {
          resolveProbe(-1)
        },
      },
    }).catch(() => resolveProbe(-1))
  })
  const expectedBatchBytes = expectedFrameBytes > 0 ? expectedFrameBytes * pipeline : -1

  const runPhase = async (phaseMs: number): Promise<{ completed: number; elapsedSec: number }> => {
    let completed = 0
    let running = true
    const t0 = performance.now()
    const deadline = t0 + phaseMs
    const sockets = new Set<import("bun").Socket<undefined>>()

    const hardStop = setTimeout(() => {
      running = false
      for (const s of sockets) {
        try {
          s.end()
        } catch {
          // ignore
        }
      }
    }, phaseMs + 600)

    const spawnConn = (port: number) =>
      new Promise<void>((resolveConn) => {
        let receivedBytes = 0
        let leftover: Uint8Array | null = null
        let inFlight = 0
        let sock: import("bun").Socket<undefined> | null = null
        let done = false
        const finish = () => {
          if (done) return
          done = true
          if (sock) sockets.delete(sock)
          resolveConn()
        }
        const send = () => {
          if (!running || !sock || performance.now() >= deadline) {
            running = false
            try {
              sock?.end()
            } catch {
              // ignore
            }
            finish()
            return
          }
          receivedBytes = 0
          inFlight = pipeline
          sock.write(batchBytes)
        }
        Bun.connect({
          hostname: "127.0.0.1",
          port,
          socket: {
            open(s) {
              sock = s
              sockets.add(s)
              send()
            },
            data(_s, chunk) {
              if (expectedBatchBytes > 0) {
                receivedBytes += chunk.byteLength
                if (receivedBytes >= expectedBatchBytes) {
                  completed += pipeline
                  send()
                }
                return
              }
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
                offset = msgEnd
                inFlight--
                completed++
              }
              if (offset < len) leftover = data.slice(offset)
              if (inFlight <= 0) send()
            },
            close: finish,
            error: finish,
          },
        }).catch(finish)
      })

    const tasks: Promise<void>[] = []
    for (let i = 0; i < conns; i++) {
      tasks.push(spawnConn(ports[i % ports.length]!))
    }
    await Promise.all(tasks)
    clearTimeout(hardStop)
    return { completed, elapsedSec: (performance.now() - t0) / 1000 }
  }

  if (warmupMs > 0) await runPhase(warmupMs)
  const measured = await runPhase(durationMs)
  console.log(JSON.stringify(measured))
}

if (process.env.TFB_LOAD_WORKER === "1") {
  await runLoadWorker()
  process.exit(0)
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

const WORKSPACE = resolve(import.meta.dir, "..")
const CORE_INDEX = resolve(WORKSPACE, "packages/core/src/index.ts")
const BENCH_ROOT = join(tmpdir(), "hyper-tfb-suite-v15")
const DEPS_DIR = join(BENCH_ROOT, "deps")
const APPS_DIR = join(DEPS_DIR, "apps")
const BINS_DIR = join(BENCH_ROOT, "bins")

const CPU_CORES = availableParallelism ? availableParallelism() : cpus().length
// Split cores cleanly between servers and load generators so client never bottlenecks:
// e.g. on 10 cores: 6 server workers + 4 load generator workers (256 total conns).
const SERVER_WORKERS = Number(
  process.env.TFB_SERVER_WORKERS ?? Math.max(1, Math.floor(CPU_CORES * 0.6)),
)
const LOAD_WORKERS = Number(process.env.TFB_LOAD_WORKERS ?? Math.max(1, CPU_CORES - SERVER_WORKERS))
const TOTAL_CONNS = Number(process.env.TFB_CONNS ?? 256)
const DURATION_MS = Number(process.env.TFB_DURATION_MS ?? 5000)
const WARMUP_MS = Number(process.env.TFB_WARMUP_MS ?? 1200)

const PLAINTEXT_REQ = "GET /plaintext HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n"
const JSON_REQ = "GET /json HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n"

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

async function ensureDeps(): Promise<void> {
  await mkdir(DEPS_DIR, { recursive: true })
  await mkdir(APPS_DIR, { recursive: true })
  await mkdir(BINS_DIR, { recursive: true })

  const required = [
    "node_modules/elysia/package.json",
    "node_modules/hono/package.json",
    "node_modules/fastify/package.json",
    "node_modules/koa/package.json",
    "node_modules/@koa/router/package.json",
    "node_modules/express/package.json",
    "node_modules/@nestjs/core/package.json",
    "node_modules/@nestjs/platform-express/package.json",
  ]
  const missing = []
  for (const r of required) {
    if (!(await exists(join(DEPS_DIR, r)))) missing.push(r)
  }
  if (missing.length > 0) {
    console.log(
      "Installing Elysia, Hono, Fastify, Koa, Express, and NestJS into isolated temp dir...",
    )
    await writeFile(
      join(DEPS_DIR, "package.json"),
      JSON.stringify({
        name: "hyper-tfb-deps",
        private: true,
        dependencies: {
          elysia: "latest",
          hono: "latest",
          fastify: "latest",
          koa: "latest",
          "@koa/router": "latest",
          express: "latest",
          "@nestjs/core": "latest",
          "@nestjs/common": "latest",
          "@nestjs/platform-express": "latest",
          "reflect-metadata": "latest",
          rxjs: "latest",
        },
      }),
    )
    const proc = Bun.spawn(["bun", "install", "--no-progress"], {
      cwd: DEPS_DIR,
      stdout: "pipe",
      stderr: "pipe",
    })
    if ((await proc.exited) !== 0) {
      throw new Error(`bun install failed:\n${await new Response(proc.stderr).text()}`)
    }
  }
}

interface FrameworkSpec {
  readonly id: string
  readonly name: string
  readonly runtime: string
  readonly cmd: string[]
  readonly cwd?: string
}

/**
 * Resolve the real `node` binary on PATH, skipping `bun run`'s temporary
 * `bun-node-*` shim directory so Node.js competitors actually run on V8/Node!
 */
async function resolveRealNode(): Promise<{ bin: string; version: string }> {
  const dirs = (process.env.PATH ?? "").split(":")
  for (const dir of dirs) {
    if (!dir || dir.includes("bun-node")) continue
    const candidate = join(dir, "node")
    if (!(await exists(candidate))) continue
    const proc = Bun.spawn([candidate, "--version"], { stdout: "pipe", stderr: "pipe" })
    const out = (await new Response(proc.stdout).text()).trim()
    if ((await proc.exited) === 0 && out.startsWith("v")) {
      return { bin: candidate, version: out }
    }
  }
  throw new Error("Could not find a real Node.js binary on PATH")
}

async function generateCompetitors(nodeBin: string): Promise<FrameworkSpec[]> {
  const elysiaBun = join(DEPS_DIR, "node_modules/elysia/dist/bun/index.js")
  const elysiaEntry = (await exists(elysiaBun))
    ? elysiaBun
    : join(DEPS_DIR, "node_modules/elysia/dist/index.js")
  const honoEntry = join(DEPS_DIR, "node_modules/hono/dist/index.js")

  // 1. Hyper (Bun 1.5 AOT — TechEmpower spec: dynamic /plaintext and /json handlers)
  const hyperFile = join(APPS_DIR, "hyper.ts")
  await writeFile(
    hyperFile,
    `
import { app, route, MINIMAL_SECURITY } from ${JSON.stringify(CORE_INDEX)}
const PORT = Number(process.env.PORT ?? 0)
const api = app({
  security: MINIMAL_SECURITY,
  routes: [
    route.get("/plaintext").handle(() => "Hello, World!"),
    route.get("/json").handle(() => ({ message: "Hello, World!" })),
  ],
})
const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  routes: api.routes,
  fetch: api.fetch,
})
console.log("READY:" + server.port)
`,
  )

  // Compile Hyper with Bun 1.5 AOT (`bun compile --production --trim`) with full types preserved
  const hyperBin = join(BINS_DIR, "hyper-aot")
  console.log("Compiling Hyper with Bun 1.5 AOT (`bun compile --production --trim`)...")
  const compileProc = Bun.spawn(
    [
      "bun",
      "compile",
      "--production",
      "--trim",
      `--tsconfig-override=${resolve(WORKSPACE, "tsconfig.base.json")}`,
      `--outfile=${hyperBin}`,
      hyperFile,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  if ((await compileProc.exited) !== 0) {
    throw new Error(`bun compile failed:\n${await new Response(compileProc.stderr).text()}`)
  }

  // 2. Elysia (Bun 1.5 — official TechEmpower handler style)
  const elysiaFile = join(APPS_DIR, "elysia.ts")
  await writeFile(
    elysiaFile,
    `
import { Elysia } from ${JSON.stringify(elysiaEntry)}
const PORT = Number(process.env.PORT ?? 0)
const server = new Elysia()
  .get("/plaintext", () => "Hello, World!")
  .get("/json", () => ({ message: "Hello, World!" }))
  .listen({ port: PORT, hostname: "127.0.0.1" })
console.log("READY:" + server.server!.port)
`,
  )

  // 3. Hono (Bun 1.5 — official TechEmpower handler style)
  const honoFile = join(APPS_DIR, "hono.ts")
  await writeFile(
    honoFile,
    `
import { Hono } from ${JSON.stringify(honoEntry)}
const PORT = Number(process.env.PORT ?? 0)
const h = new Hono()
h.get("/plaintext", (c) => c.text("Hello, World!"))
h.get("/json", (c) => c.json({ message: "Hello, World!" }))
const server = Bun.serve({ port: PORT, hostname: "127.0.0.1", fetch: h.fetch })
console.log("READY:" + server.port)
`,
  )

  // 4. Fastify (Node.js — official TechEmpower handler style)
  const fastifyFile = join(APPS_DIR, "fastify.mjs")
  await writeFile(
    fastifyFile,
    `
import Fastify from "fastify"
const app = Fastify({ logger: false })
app.get("/plaintext", (_req, reply) => {
  reply.type("text/plain; charset=utf-8").send("Hello, World!")
})
app.get("/json", (_req, reply) => {
  reply.send({ message: "Hello, World!" })
})
const addr = await app.listen({ port: Number(process.env.PORT ?? 0), host: "127.0.0.1" })
const port = new URL(addr).port
console.log("READY:" + port)
`,
  )

  // 5. Koa (Node.js — official TechEmpower handler style with @koa/router)
  const koaFile = join(APPS_DIR, "koa.mjs")
  await writeFile(
    koaFile,
    `
import Koa from "koa"
import Router from "@koa/router"
const app = new Koa()
const router = new Router()
router.get("/plaintext", (ctx) => {
  ctx.type = "text/plain; charset=utf-8"
  ctx.body = "Hello, World!"
})
router.get("/json", (ctx) => {
  ctx.body = { message: "Hello, World!" }
})
app.use(router.routes())
const srv = app.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
  console.log("READY:" + srv.address().port)
})
`,
  )

  // 6. Express (Node.js — official TechEmpower handler style)
  const expressFile = join(APPS_DIR, "express.mjs")
  await writeFile(
    expressFile,
    `
import express from "express"
const app = express()
app.disable("etag")
app.disable("x-powered-by")
app.get("/plaintext", (_req, res) => {
  res.type("text/plain").send("Hello, World!")
})
app.get("/json", (_req, res) => {
  res.json({ message: "Hello, World!" })
})
const srv = app.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
  console.log("READY:" + srv.address().port)
})
`,
  )

  // 7. NestJS (Node.js — @nestjs/core + @nestjs/platform-express)
  const nestFile = join(APPS_DIR, "nest.mjs")
  await writeFile(
    nestFile,
    `
import "reflect-metadata"
import { Controller, Get, Header, Module } from "@nestjs/common"
import { NestFactory } from "@nestjs/core"

class AppController {
  plaintext() {
    return "Hello, World!"
  }
  json() {
    return { message: "Hello, World!" }
  }
}
Controller()(AppController)
Get("plaintext")(AppController.prototype, "plaintext", Object.getOwnPropertyDescriptor(AppController.prototype, "plaintext"))
Header("Content-Type", "text/plain")(AppController.prototype, "plaintext", Object.getOwnPropertyDescriptor(AppController.prototype, "plaintext"))
Get("json")(AppController.prototype, "json", Object.getOwnPropertyDescriptor(AppController.prototype, "json"))

class AppModule {}
Module({ controllers: [AppController] })(AppModule)

const app = await NestFactory.create(AppModule, { logger: false })
await app.listen(Number(process.env.PORT ?? 0), "127.0.0.1")
const srv = app.getHttpServer()
console.log("READY:" + srv.address().port)
`,
  )

  return [
    { id: "hyper-aot", name: "Hyper", runtime: "Bun AOT", cmd: [hyperBin] },
    { id: "elysia", name: "Elysia", runtime: "Bun", cmd: ["bun", "run", elysiaFile] },
    { id: "hono", name: "Hono", runtime: "Bun", cmd: ["bun", "run", honoFile] },
    { id: "fastify", name: "Fastify", runtime: "Node", cmd: [nodeBin, fastifyFile], cwd: DEPS_DIR },
    { id: "koa", name: "Koa", runtime: "Node", cmd: [nodeBin, koaFile], cwd: DEPS_DIR },
    { id: "express", name: "Express", runtime: "Node", cmd: [nodeBin, expressFile], cwd: DEPS_DIR },
    { id: "nest", name: "Nest", runtime: "Node", cmd: [nodeBin, nestFile], cwd: DEPS_DIR },
  ]
}

async function spawnWorkerPool(
  spec: FrameworkSpec,
  count: number,
): Promise<{ procs: Array<ReturnType<typeof Bun.spawn>>; ports: number[] }> {
  const procs: Array<ReturnType<typeof Bun.spawn>> = []
  const ports: number[] = []

  const starts = Array.from({ length: count }, async () => {
    const proc = Bun.spawn(spec.cmd, {
      cwd: spec.cwd ?? WORKSPACE,
      env: { ...process.env, NODE_ENV: "production", PORT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    })
    procs.push(proc)

    const reader = proc.stdout.getReader()
    const dec = new TextDecoder()
    let buf = ""
    let port = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value)
      const m = /READY:(\d+)/.exec(buf)
      if (m) {
        port = Number.parseInt(m[1]!, 10)
        break
      }
    }
    reader.releaseLock()
    if (!port) {
      const err = await new Response(proc.stderr).text()
      throw new Error(`${spec.name} worker failed to start:\n${err}`)
    }
    return port
  })

  for (const p of await Promise.all(starts)) ports.push(p)
  return { procs, ports }
}

async function verifyEndpoints(spec: FrameworkSpec, port: number): Promise<void> {
  const pt = await fetch(`http://127.0.0.1:${port}/plaintext`)
  const ptBody = await pt.text()
  if (pt.status !== 200 || ptBody !== "Hello, World!") {
    throw new Error(
      `${spec.name} /plaintext failed: status=${pt.status} body=${JSON.stringify(ptBody)}`,
    )
  }
  const js = await fetch(`http://127.0.0.1:${port}/json`)
  const jsBody = (await js.json()) as { message?: string }
  if (js.status !== 200 || jsBody.message !== "Hello, World!") {
    throw new Error(`${spec.name} /json failed: status=${js.status} body=${JSON.stringify(jsBody)}`)
  }
}

async function runDistributedLoad(
  ports: readonly number[],
  rawReq: string,
  pipeline: number,
): Promise<number> {
  const connsPerWorker = Math.max(1, Math.floor(TOTAL_CONNS / LOAD_WORKERS))
  const workers = Array.from({ length: LOAD_WORKERS }, () =>
    Bun.spawn(["bun", "run", import.meta.path], {
      env: {
        ...process.env,
        TFB_LOAD_WORKER: "1",
        TFB_PORTS: ports.join(","),
        TFB_RAW_REQ: rawReq,
        TFB_CONNS: String(connsPerWorker),
        TFB_PIPELINE: String(pipeline),
        TFB_DURATION_MS: String(DURATION_MS),
        TFB_WARMUP_MS: String(WARMUP_MS),
      },
      stdout: "pipe",
      stderr: "pipe",
    }),
  )

  let totalRps = 0
  for (const w of workers) {
    const out = (await new Response(w.stdout).text()).trim()
    const code = await w.exited
    if (code !== 0) {
      throw new Error(`load worker exited ${code}: ${await new Response(w.stderr).text()}`)
    }
    const parsed = JSON.parse(out) as { completed: number; elapsedSec: number }
    totalRps += parsed.completed / parsed.elapsedSec
  }
  return Math.round(totalRps)
}

interface TfbResult {
  readonly id: string
  readonly name: string
  readonly runtime: string
  readonly plaintextRps: number
  readonly jsonRps: number
}

async function main(): Promise<void> {
  const { bin: nodeBin, version: nodeVersion } = await resolveRealNode()

  console.log(
    `TechEmpower-spec Benchmark — Bun ${Bun.version} vs Node ${nodeVersion} (${process.platform}/${process.arch}, ${CPU_CORES} cores)`,
  )
  console.log(
    `Config: ${SERVER_WORKERS} server workers | ${LOAD_WORKERS} load workers | ${TOTAL_CONNS} conns | PlainText p=16, JSON p=1 | ${DURATION_MS}ms/run\n`,
  )

  await ensureDeps()
  const specs = await generateCompetitors(nodeBin)
  const results: TfbResult[] = []

  for (const spec of specs) {
    process.stdout.write(`Benchmarking ${spec.name} (${spec.runtime})... `)
    const { procs, ports } = await spawnWorkerPool(spec, SERVER_WORKERS)
    try {
      await verifyEndpoints(spec, ports[0]!)
      const plaintextRps = await runDistributedLoad(ports, PLAINTEXT_REQ, 16)
      const jsonRps = await runDistributedLoad(ports, JSON_REQ, 1)
      results.push({
        id: spec.id,
        name: spec.name,
        runtime: spec.runtime,
        plaintextRps,
        jsonRps,
      })
      console.log(
        `PlainText: ${plaintextRps.toLocaleString()} reqs/s | JSON: ${jsonRps.toLocaleString()} reqs/s`,
      )
    } finally {
      for (const p of procs) p.kill()
      await Promise.all(procs.map((p) => p.exited))
    }
  }

  // Sort & display summary
  const byPlaintext = [...results].sort((a, b) => b.plaintextRps - a.plaintextRps)
  const hyper = results.find((r) => r.id === "hyper-aot")!
  const express = results.find((r) => r.id === "express")!
  const fastify = results.find((r) => r.id === "fastify")!

  console.log("\n=== TechEmpower PlainText (GET /plaintext, c=256, pipeline=16) ===")
  for (const r of byPlaintext) {
    const barLen = Math.max(1, Math.round((r.plaintextRps / byPlaintext[0]!.plaintextRps) * 40))
    console.log(
      `${`${r.name} (${r.runtime})`.padEnd(22)} ${"█".repeat(barLen).padEnd(40)} ${r.plaintextRps.toLocaleString().padStart(12)} reqs/s`,
    )
  }

  const byJson = [...results].sort((a, b) => b.jsonRps - a.jsonRps)
  console.log("\n=== TechEmpower JSON (GET /json, c=256, pipeline=1) ===")
  for (const r of byJson) {
    const barLen = Math.max(1, Math.round((r.jsonRps / byJson[0]!.jsonRps) * 40))
    console.log(
      `${`${r.name} (${r.runtime})`.padEnd(22)} ${"█".repeat(barLen).padEnd(40)} ${r.jsonRps.toLocaleString().padStart(12)} reqs/s`,
    )
  }

  console.log(
    `\nMultipliers (PlainText): ${(hyper.plaintextRps / express.plaintextRps).toFixed(1)}x faster than Express | ${(hyper.plaintextRps / fastify.plaintextRps).toFixed(1)}x faster than Fastify`,
  )
  console.log(
    `Multipliers (JSON):      ${(hyper.jsonRps / express.jsonRps).toFixed(1)}x faster than Express | ${(hyper.jsonRps / fastify.jsonRps).toFixed(1)}x faster than Fastify`,
  )

  const outDir = resolve(WORKSPACE, "bench-reports")
  await mkdir(outDir, { recursive: true })
  const report = {
    date: new Date().toISOString().slice(0, 10),
    bunVersion: Bun.version,
    nodeVersion,
    platform: `${process.platform}/${process.arch}`,
    cpuModel: cpus()[0]?.model ?? "unknown",
    cpuCores: CPU_CORES,
    serverWorkers: SERVER_WORKERS,
    loadWorkers: LOAD_WORKERS,
    connections: TOTAL_CONNS,
    durationMs: DURATION_MS,
    results,
  }
  const outFile = join(outDir, "techempower.json")
  await writeFile(outFile, JSON.stringify(report, null, 2))
  console.log(`\nSaved TechEmpower report -> ${outFile}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
