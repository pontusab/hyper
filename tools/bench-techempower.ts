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
 *   - Hyper        (Bun 1.5 AOT via `bun compile --production --trim`)
 *   - Elysia v2 RC (Bun 1.5 AOT via `bun compile --production --trim`, `elysia@rc`)
 *   - Elysia       (Bun 1.5 AOT via `bun compile --production --trim`, `elysia@latest`)
 *   - Hono         (Bun 1.5 AOT via `bun compile --production --trim`)
 *   - Gin          (Go, release binary, GOMAXPROCS=1 per worker)
 *   - Fastify      (Node.js)
 *   - Koa          (Node.js)
 *   - Express      (Node.js)
 *   - Nest         (Node.js, @nestjs/core + @nestjs/platform-express)
 *   - Laravel      (PHP, Laravel Octane + FrankenPHP, 1 worker)
 *
 * Note on macOS vs Linux SO_REUSEPORT:
 *   On Linux, SO_REUSEPORT distributes connections across workers bound to one port.
 *   On macOS, the BSD kernel routes all SO_REUSEPORT connections to a single socket.
 *   To give EVERY framework identical multi-core scaling on both macOS and Linux,
 *   we spawn `SERVER_WORKERS` identical server processes (each bound to port `base + i`)
 *   and distribute the 256 connections evenly across the workers from `LOAD_WORKERS`
 *   parallel client processes.
 */

import { chmod, mkdir, stat, writeFile } from "node:fs/promises"
import { availableParallelism, cpus, tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Load-generator child worker mode (self-invoked with TFB_LOAD_WORKER=1).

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

  // Calibrate fixed response frame size once to skip per-response scanning in the TCP loop.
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
            const statusLine = new TextDecoder().decode(acc.subarray(0, 12))
            s.end()
            resolveProbe(statusLine === "HTTP/1.1 200" ? end : -1)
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

// Orchestrator

const WORKSPACE = resolve(import.meta.dir, "..")
const CORE_INDEX = resolve(WORKSPACE, "packages/core/src/index.ts")
const BENCH_ROOT = join(tmpdir(), "hyper-tfb-suite-v15")
const DEPS_DIR = join(BENCH_ROOT, "deps")
const APPS_DIR = join(DEPS_DIR, "apps")
const BINS_DIR = join(BENCH_ROOT, "bins")

const CPU_CORES = availableParallelism ? availableParallelism() : cpus().length
// Split cores between servers and load generators so the client never bottlenecks.
const SERVER_WORKERS = Number(
  process.env.TFB_SERVER_WORKERS ?? Math.max(1, Math.floor(CPU_CORES * 0.6)),
)
const LOAD_WORKERS = Number(process.env.TFB_LOAD_WORKERS ?? Math.max(1, CPU_CORES - SERVER_WORKERS))
const TOTAL_CONNS = Number(process.env.TFB_CONNS ?? 256)
const DURATION_MS = Number(process.env.TFB_DURATION_MS ?? 5000)
const WARMUP_MS = Number(process.env.TFB_WARMUP_MS ?? 1200)
const TRIALS = Math.max(1, Number(process.env.TFB_TRIALS ?? 1))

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

  // Install Elysia v2 RC in its own isolated dir so it coexists with Elysia 1.x.
  const elysiaV2Dir = join(DEPS_DIR, "elysia-v2")
  if (!(await exists(join(elysiaV2Dir, "node_modules/elysia/package.json")))) {
    console.log("Installing Elysia v2 RC (elysia@rc) into isolated temp dir...")
    await mkdir(elysiaV2Dir, { recursive: true })
    await writeFile(
      join(elysiaV2Dir, "package.json"),
      JSON.stringify({
        name: "hyper-tfb-elysia-v2",
        private: true,
        dependencies: { elysia: "rc" },
      }),
    )
    const proc = Bun.spawn(["bun", "install", "--no-progress"], {
      cwd: elysiaV2Dir,
      stdout: "pipe",
      stderr: "pipe",
    })
    if ((await proc.exited) !== 0) {
      throw new Error(`bun install elysia@rc failed:\n${await new Response(proc.stderr).text()}`)
    }
  }
}

interface FrameworkSpec {
  readonly id: string
  readonly name: string
  readonly runtime: string
  readonly cmd: string[]
  readonly cwd?: string
  readonly env?: Record<string, string>
  readonly readyMode?: "stdout" | "http"
}

async function whichBin(name: string): Promise<string | null> {
  const dirs = (process.env.PATH ?? "").split(":")
  for (const dir of dirs) {
    if (!dir) continue
    const candidate = join(dir, name)
    if (await exists(candidate)) return candidate
  }
  return null
}

function getFreePort(): number {
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const port = srv.port!
  srv.stop(true)
  return port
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

  // 2. Elysia (Bun 1.5 AOT — official TechEmpower handler style)
  const elysiaFile = join(DEPS_DIR, "elysia-app.ts")
  await writeFile(
    elysiaFile,
    `
import { Elysia } from "elysia"
const PORT = Number(process.env.PORT ?? 0)
const server = new Elysia()
  .get("/plaintext", () => "Hello, World!")
  .get("/json", () => ({ message: "Hello, World!" }))
  .listen({ port: PORT, hostname: "127.0.0.1" })
console.log("READY:" + server.server!.port)
`,
  )
  const elysiaBin = join(BINS_DIR, "elysia-aot")
  console.log("Compiling Elysia with Bun 1.5 AOT (`bun compile --production --trim`)...")
  const elysiaCompile = Bun.spawn(
    ["bun", "compile", "--production", "--trim", `--outfile=${elysiaBin}`, elysiaFile],
    { stdout: "pipe", stderr: "pipe" },
  )
  if ((await elysiaCompile.exited) !== 0) {
    throw new Error(
      `bun compile elysia failed:\n${await new Response(elysiaCompile.stderr).text()}`,
    )
  }

  // 3. Hono (Bun 1.5 AOT — official TechEmpower handler style)
  const honoFile = join(DEPS_DIR, "hono-app.ts")
  await writeFile(
    honoFile,
    `
import { Hono } from "hono"
const PORT = Number(process.env.PORT ?? 0)
const h = new Hono()
h.get("/plaintext", (c) => c.text("Hello, World!"))
h.get("/json", (c) => c.json({ message: "Hello, World!" }))
const server = Bun.serve({ port: PORT, hostname: "127.0.0.1", fetch: h.fetch })
console.log("READY:" + server.port)
`,
  )
  const honoBin = join(BINS_DIR, "hono-aot")
  console.log("Compiling Hono with Bun 1.5 AOT (`bun compile --production --trim`)...")
  const honoCompile = Bun.spawn(
    ["bun", "compile", "--production", "--trim", `--outfile=${honoBin}`, honoFile],
    { stdout: "pipe", stderr: "pipe" },
  )
  if ((await honoCompile.exited) !== 0) {
    throw new Error(`bun compile hono failed:\n${await new Response(honoCompile.stderr).text()}`)
  }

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

  // 2b. Elysia v2 RC (Bun 1.5 AOT — resolves package `aot` export condition)
  const elysiaV2Dir = join(DEPS_DIR, "elysia-v2")
  const elysiaV2File = join(elysiaV2Dir, "elysia-v2-app.ts")
  await writeFile(
    elysiaV2File,
    `
import { Elysia } from "elysia"
const PORT = Number(process.env.PORT ?? 0)
const server = new Elysia()
  .get("/plaintext", () => "Hello, World!")
  .get("/json", () => ({ message: "Hello, World!" }))
  .listen({ port: PORT, hostname: "127.0.0.1" })
console.log("READY:" + server.server!.port)
`,
  )
  const elysiaV2Bin = join(BINS_DIR, "elysia-v2-aot")
  console.log("Compiling Elysia v2 RC with Bun 1.5 AOT (`bun compile --production --trim`)...")
  const elysiaV2Compile = Bun.spawn(
    ["bun", "compile", "--production", "--trim", `--outfile=${elysiaV2Bin}`, elysiaV2File],
    { stdout: "pipe", stderr: "pipe" },
  )
  if ((await elysiaV2Compile.exited) !== 0) {
    throw new Error(
      `bun compile elysia-v2 failed:\n${await new Response(elysiaV2Compile.stderr).text()}`,
    )
  }

  const specs: FrameworkSpec[] = [
    { id: "hyper-aot", name: "Hyper", runtime: "Bun AOT", cmd: [hyperBin] },
    { id: "elysia-v2", name: "Elysia v2 RC", runtime: "Bun AOT", cmd: [elysiaV2Bin] },
    { id: "elysia", name: "Elysia", runtime: "Bun AOT", cmd: [elysiaBin] },
    { id: "hono", name: "Hono", runtime: "Bun AOT", cmd: [honoBin] },
    { id: "fastify", name: "Fastify", runtime: "Node", cmd: [nodeBin, fastifyFile], cwd: DEPS_DIR },
    { id: "koa", name: "Koa", runtime: "Node", cmd: [nodeBin, koaFile], cwd: DEPS_DIR },
    { id: "express", name: "Express", runtime: "Node", cmd: [nodeBin, expressFile], cwd: DEPS_DIR },
    { id: "nest", name: "Nest", runtime: "Node", cmd: [nodeBin, nestFile], cwd: DEPS_DIR },
  ]

  // 8. Gin (Go — release mode, GOMAXPROCS=1 per worker for 1-worker parity)
  const goBin = await whichBin("go")
  if (goBin) {
    const ginDir = join(APPS_DIR, "gin-app")
    const ginBin = join(BINS_DIR, "gin-tfb")
    await mkdir(ginDir, { recursive: true })
    await writeFile(
      join(ginDir, "main.go"),
      `package main

import (
	"fmt"
	"net"
	"net/http"
	"os"

	"github.com/gin-gonic/gin"
)

type Message struct {
	Message string \`json:"message"\`
}

func main() {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.GET("/plaintext", func(c *gin.Context) {
		c.String(http.StatusOK, "Hello, World!")
	})
	r.GET("/json", func(c *gin.Context) {
		c.JSON(http.StatusOK, Message{Message: "Hello, World!"})
	})

	port := os.Getenv("PORT")
	if port == "" {
		port = "0"
	}
	ln, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		panic(err)
	}
	fmt.Printf("READY:%d\\n", ln.Addr().(*net.TCPAddr).Port)
	_ = http.Serve(ln, r)
}
`,
    )
    if (!(await exists(ginBin))) {
      console.log("Compiling Gin (Go) with `go build`...")
      if (!(await exists(join(ginDir, "go.mod")))) {
        const initProc = Bun.spawn([goBin, "mod", "init", "gin-tfb"], {
          cwd: ginDir,
          stdout: "pipe",
          stderr: "pipe",
        })
        if ((await initProc.exited) !== 0) {
          throw new Error(`go mod init failed:\n${await new Response(initProc.stderr).text()}`)
        }
        const getProc = Bun.spawn([goBin, "get", "github.com/gin-gonic/gin@latest"], {
          cwd: ginDir,
          stdout: "pipe",
          stderr: "pipe",
        })
        if ((await getProc.exited) !== 0) {
          throw new Error(`go get gin failed:\n${await new Response(getProc.stderr).text()}`)
        }
      }
      const buildProc = Bun.spawn([goBin, "build", "-o", ginBin, "."], {
        cwd: ginDir,
        stdout: "pipe",
        stderr: "pipe",
      })
      if ((await buildProc.exited) !== 0) {
        throw new Error(`go build gin failed:\n${await new Response(buildProc.stderr).text()}`)
      }
    }
    specs.push({
      id: "gin",
      name: "Gin",
      runtime: "Go",
      cmd: [ginBin],
      env: { GOMAXPROCS: "1" },
    })
  }

  // 9. Laravel (PHP — Laravel Octane + FrankenPHP worker mode, 1 worker)
  const phpBin = await whichBin("php")
  const composerBin = await whichBin("composer")
  if (phpBin && composerBin && process.platform === "darwin" && process.arch === "arm64") {
    const frankenBin = join(BINS_DIR, "frankenphp")
    if (!(await exists(frankenBin))) {
      console.log("Downloading FrankenPHP static binary for Laravel Octane...")
      const res = await fetch(
        "https://github.com/php/frankenphp/releases/download/v1.14.2/frankenphp-mac-arm64",
      )
      if (!res.ok) {
        throw new Error(`Failed to download FrankenPHP: HTTP ${res.status}`)
      }
      await writeFile(frankenBin, new Uint8Array(await res.arrayBuffer()))
      await chmod(frankenBin, 0o755)
    }

    const laravelDir = join(APPS_DIR, "laravel-app")
    if (!(await exists(join(laravelDir, "vendor/laravel/octane/composer.json")))) {
      console.log("Setting up Laravel + Octane (FrankenPHP) in isolated temp dir...")
      if (!(await exists(join(laravelDir, "artisan")))) {
        const createProc = Bun.spawn(
          [
            composerBin,
            "create-project",
            "laravel/laravel",
            laravelDir,
            "--no-interaction",
            "--no-progress",
            "--prefer-dist",
            "--ignore-platform-req=php",
          ],
          { stdout: "pipe", stderr: "pipe" },
        )
        if ((await createProc.exited) !== 0) {
          throw new Error(
            `composer create-project laravel failed:\n${await new Response(createProc.stderr).text()}`,
          )
        }
      }
      const reqProc = Bun.spawn(
        [
          composerBin,
          "require",
          "laravel/octane",
          "--no-interaction",
          "--no-progress",
          "--ignore-platform-req=php",
        ],
        { cwd: laravelDir, stdout: "pipe", stderr: "pipe" },
      )
      if ((await reqProc.exited) !== 0) {
        throw new Error(
          `composer require laravel/octane failed:\n${await new Response(reqProc.stderr).text()}`,
        )
      }
      await Bun.spawn([composerBin, "dump-autoload", "--optimize", "--no-interaction"], {
        cwd: laravelDir,
        stdout: "pipe",
        stderr: "pipe",
      }).exited
    }

    // Register bare /plaintext and /json routes (without session/CSRF web middleware)
    // and warm Laravel's route & config caches for production parity.
    await writeFile(
      join(laravelDir, "routes/api.php"),
      `<?php
use Illuminate\\Support\\Facades\\Route;

Route::get('/plaintext', fn () => response('Hello, World!', 200, ['Content-Type' => 'text/plain']));
Route::get('/json', fn () => response()->json(['message' => 'Hello, World!']));
`,
    )
    await writeFile(
      join(laravelDir, "bootstrap/app.php"),
      `<?php
use Illuminate\\Foundation\\Application;
use Illuminate\\Foundation\\Configuration\\Exceptions;
use Illuminate\\Foundation\\Configuration\\Middleware;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        api: __DIR__.'/../routes/api.php',
        apiPrefix: '',
    )
    ->withMiddleware(function (Middleware $middleware): void {})
    ->withExceptions(function (Exceptions $exceptions): void {})
    ->create();
`,
    )
    if (!(await exists(join(laravelDir, "public/frankenphp-worker.php")))) {
      await Bun.spawn(
        [
          frankenBin,
          "php-cli",
          "artisan",
          "octane:install",
          "--server=frankenphp",
          "--no-interaction",
        ],
        { cwd: laravelDir, stdout: "pipe", stderr: "pipe" },
      ).exited
    }

    const laravelPublic = join(laravelDir, "public")
    const laravelCaddyfile = join(laravelDir, "Caddyfile.bench")
    await writeFile(
      laravelCaddyfile,
      `{
\tadmin off
\tauto_https off
\tpersist_config off
\tfrankenphp {
\t\tnum_threads 2
\t\tphp_ini opcache.enable 1
\t\tphp_ini opcache.validate_timestamps 0
\t\tphp_ini opcache.jit tracing
\t\tphp_ini opcache.jit_buffer_size 128M
\t\tphp_ini opcache.memory_consumption 256
\t\tphp_ini opcache.interned_strings_buffer 32
\t\tworker {
\t\t\tfile "{$APP_PUBLIC_PATH}/frankenphp-worker.php"
\t\t\tnum 1
\t\t}
\t}
}

http://127.0.0.1:{$PORT} {
\troute {
\t\troot * "{$APP_PUBLIC_PATH}"
\t\tphp_server {
\t\t\tindex frankenphp-worker.php
\t\t\ttry_files {path} frankenphp-worker.php
\t\t}
\t}
}
`,
    )

    const laravelProdEnv = {
      ...process.env,
      APP_ENV: "production",
      APP_DEBUG: "false",
      OCTANE_SERVER: "frankenphp",
    }
    await Bun.spawn([frankenBin, "php-cli", "artisan", "route:cache"], {
      cwd: laravelDir,
      env: laravelProdEnv,
      stdout: "pipe",
      stderr: "pipe",
    }).exited
    await Bun.spawn([frankenBin, "php-cli", "artisan", "config:cache"], {
      cwd: laravelDir,
      env: laravelProdEnv,
      stdout: "pipe",
      stderr: "pipe",
    }).exited

    specs.push({
      id: "laravel",
      name: "Laravel",
      runtime: "PHP",
      cwd: laravelDir,
      readyMode: "http",
      env: {
        APP_ENV: "production",
        APP_DEBUG: "false",
        OCTANE_SERVER: "frankenphp",
        APP_BASE_PATH: laravelDir,
        APP_PUBLIC_PATH: laravelPublic,
        MAX_REQUESTS: "10000000",
        GOMAXPROCS: "1",
      },
      cmd: [frankenBin, "run", "--config", laravelCaddyfile],
    })
  }

  return specs
}

async function spawnWorkerPool(
  spec: FrameworkSpec,
  count: number,
): Promise<{ procs: Array<ReturnType<typeof Bun.spawn>>; ports: number[] }> {
  const procs: Array<ReturnType<typeof Bun.spawn>> = []
  const ports: number[] = []

  const starts = Array.from({ length: count }, async () => {
    const fixedPort = spec.readyMode === "http" ? getFreePort() : 0
    const proc = Bun.spawn(spec.cmd, {
      cwd: spec.cwd ?? WORKSPACE,
      env: { ...process.env, NODE_ENV: "production", PORT: String(fixedPort), ...spec.env },
      stdout: "pipe",
      stderr: "pipe",
    })
    procs.push(proc)

    if (spec.readyMode === "http") {
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${fixedPort}/plaintext`)
          if (res.status === 200) return fixedPort
        } catch {
          // Server still booting.
        }
        await Bun.sleep(100)
      }
      const err = await new Response(proc.stderr).text()
      const out = await new Response(proc.stdout).text()
      throw new Error(`${spec.name} worker timed out on port ${fixedPort}:\n${out}\n${err}`)
    }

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
  const ptType = pt.headers.get("content-type")?.toLowerCase() ?? ""
  const ptBody = await pt.text()
  if (pt.status !== 200 || !ptType.includes("text/plain") || ptBody !== "Hello, World!") {
    throw new Error(
      `${spec.name} /plaintext failed: status=${pt.status} type=${JSON.stringify(ptType)} body=${JSON.stringify(ptBody)}`,
    )
  }
  const js = await fetch(`http://127.0.0.1:${port}/json`)
  const jsType = js.headers.get("content-type")?.toLowerCase() ?? ""
  const jsBody = (await js.json()) as { message?: string }
  if (
    js.status !== 200 ||
    !jsType.includes("application/json") ||
    jsBody.message !== "Hello, World!"
  ) {
    throw new Error(
      `${spec.name} /json failed: status=${js.status} type=${JSON.stringify(jsType)} body=${JSON.stringify(jsBody)}`,
    )
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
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
      const plaintextTrials: number[] = []
      const jsonTrials: number[] = []
      for (let t = 0; t < TRIALS; t++) {
        plaintextTrials.push(await runDistributedLoad(ports, PLAINTEXT_REQ, 16))
        jsonTrials.push(await runDistributedLoad(ports, JSON_REQ, 1))
      }
      const plaintextRps = median(plaintextTrials)
      const jsonRps = median(jsonTrials)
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

  console.log(`\n=== TechEmpower PlainText (GET /plaintext, c=${TOTAL_CONNS}, pipeline=16) ===`)
  for (const r of byPlaintext) {
    const barLen = Math.max(1, Math.round((r.plaintextRps / byPlaintext[0]!.plaintextRps) * 40))
    console.log(
      `${`${r.name} (${r.runtime})`.padEnd(22)} ${"█".repeat(barLen).padEnd(40)} ${r.plaintextRps.toLocaleString().padStart(12)} reqs/s`,
    )
  }

  const byJson = [...results].sort((a, b) => b.jsonRps - a.jsonRps)
  console.log(`\n=== TechEmpower JSON (GET /json, c=${TOTAL_CONNS}, pipeline=1) ===`)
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
