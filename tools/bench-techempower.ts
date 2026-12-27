#!/usr/bin/env bun
/**
 * HTTP Framework Benchmark Suite (Plaintext, JSON, Params + Query, JSON POST)
 *
 * Scenarios:
 *   1. Plaintext (`GET /plaintext`, HTTP/1.1 pipeline depth 16)
 *      - Response: 200 OK, `text/plain`, body `"Hello, World!"` (13 bytes)
 *   2. JSON Serialization (`GET /json`, no pipelining)
 *      - Response: 200 OK, `application/json`, freshly serialized `{"message":"Hello, World!"}`
 *   3. Params + Query (`GET /users/42?name=ada`, no pipelining)
 *   4. JSON POST (`POST /users`, no pipelining)
 *
 * Defaults: 5 shuffled trials × 10 s per scenario, fresh server process per trial,
 * strict HTTP 200 response verification, and latency percentiles (p50/p99).
 * Set `TFB_CLIENT=bombardier` to drive non-pipelined scenarios with `bombardier`.
 *
 * Competitors (identical worker pool on the same machine):
 *   - Hyper           (Bun 1.5 AOT via `bun compile --production --trim`, default `DEFAULT_SECURITY`)
 *   - Elysia v2 RC    (Bun.build with `elysia/plugin/aot/bun`, `elysia@rc`)
 *   - Elysia          (Bun 1.5 AOT via `bun compile --production --trim`, `elysia@latest`)
 *   - Hono            (Bun 1.5 AOT via `bun compile --production --trim`)
 *   - h3              (Bun 1.5 AOT via `bun compile --production --trim`, `h3@beta`)
 *   - Gin             (Go, release binary, GOMAXPROCS=1 per worker)
 *   - Echo            (Go, release binary, GOMAXPROCS=1 per worker)
 *   - Fastify         (Node.js)
 *   - Koa             (Node.js)
 *   - Express         (Node.js)
 *   - Nest            (Node.js, @nestjs/core + @nestjs/platform-express)
 *   - Laravel         (PHP, Laravel Octane + FrankenPHP + OPcache tracing JIT, 1 worker)
 *
 * Note on macOS vs Linux SO_REUSEPORT:
 *   On Linux, SO_REUSEPORT distributes connections across workers bound to one port.
 *   On macOS, the BSD kernel routes all SO_REUSEPORT connections to a single socket.
 *   To give EVERY framework identical multi-core scaling on both macOS and Linux,
 *   we spawn `SERVER_WORKERS` identical server processes (each bound to port `base + i`)
 *   and distribute connections evenly across workers from `LOAD_WORKERS` parallel clients.
 */

import { chmod, mkdir, stat, writeFile } from "node:fs/promises"
import { availableParallelism, cpus, tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Load-generator child worker mode (self-invoked with TFB_LOAD_WORKER=1).

const CL_BYTES = new TextEncoder().encode("content-length:")
const STATUS_200 = new TextEncoder().encode("200")
const LATENCY_RESERVOIR_SIZE = 16_384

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
  const fail = (reason: string): never => {
    console.error(`invalid run: ${reason}`)
    process.exit(1)
  }
  if (expectedFrameBytes <= 0) fail("probe response was not HTTP 200")

  const runPhase = async (
    phaseMs: number,
    recordLatency: boolean,
  ): Promise<{ completed: number; elapsedSec: number; latenciesMs: number[] }> => {
    let completed = 0
    let batchCount = 0
    const latenciesMs: number[] = []
    const t0 = performance.now()
    const deadline = t0 + phaseMs
    const sockets = new Set<import("bun").Socket<undefined>>()

    const hardStop = setTimeout(
      () => fail(`${sockets.size} connections still waiting for a response`),
      phaseMs + 600,
    )

    const spawnConn = (port: number) =>
      new Promise<void>((resolveConn) => {
        let framePos = 0
        let inFlight = 0
        let batchStart = 0
        let done = false
        const send = (sock: import("bun").Socket<undefined>) => {
          if (performance.now() >= deadline) {
            // end() can call close() synchronously.
            done = true
            sockets.delete(sock)
            sock.end()
            resolveConn()
            return
          }
          if (recordLatency) batchStart = performance.now()
          inFlight = pipeline
          sock.write(batchBytes)
        }
        Bun.connect({
          hostname: "127.0.0.1",
          port,
          socket: {
            open(s) {
              sockets.add(s)
              send(s)
            },
            data(s, chunk) {
              let i = 0
              while (i < chunk.byteLength) {
                if (inFlight === 0) fail("received more bytes than expected")
                const take = Math.min(expectedFrameBytes - framePos, chunk.byteLength - i)
                // The HTTP/1.1 status code at bytes 9-11 can span TCP chunks.
                const end = Math.min(12, framePos + take)
                for (let at = Math.max(framePos, 9); at < end; at++) {
                  if (chunk[i + at - framePos] !== STATUS_200[at - 9]) {
                    fail("response was not HTTP 200 or changed size")
                  }
                }
                framePos += take
                i += take
                if (framePos === expectedFrameBytes) {
                  framePos = 0
                  inFlight--
                  completed++
                }
              }
              if (inFlight === 0) {
                if (recordLatency) {
                  const ms = (performance.now() - batchStart) / pipeline
                  batchCount++
                  if (latenciesMs.length < LATENCY_RESERVOIR_SIZE) {
                    latenciesMs.push(ms)
                  } else {
                    const idx = Math.floor(Math.random() * batchCount)
                    if (idx < LATENCY_RESERVOIR_SIZE) latenciesMs[idx] = ms
                  }
                }
                send(s)
              }
            },
            close() {
              if (!done) fail("server closed a connection during the run")
            },
            error() {
              fail("socket error during the run")
            },
          },
        }).catch(() => fail("could not connect"))
      })

    const tasks: Promise<void>[] = []
    for (let i = 0; i < conns; i++) {
      tasks.push(spawnConn(ports[i % ports.length]!))
    }
    await Promise.all(tasks)
    clearTimeout(hardStop)
    return { completed, elapsedSec: (performance.now() - t0) / 1000, latenciesMs }
  }

  if (warmupMs > 0) await runPhase(warmupMs, false)
  const measured = await runPhase(durationMs, true)
  const sorted = measured.latenciesMs.sort((a, b) => a - b)
  const pct = (p: number) =>
    sorted.length === 0
      ? 0
      : Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]! * 1000) /
        1000
  console.log(
    JSON.stringify({
      completed: measured.completed,
      elapsedSec: measured.elapsedSec,
      p50Ms: pct(0.5),
      p99Ms: pct(0.99),
    }),
  )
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
const TOTAL_CONNS = Number(process.env.TFB_CONNS ?? 64)
const DURATION_MS = Number(process.env.TFB_DURATION_MS ?? 10_000)
const WARMUP_MS = Number(process.env.TFB_WARMUP_MS ?? 1200)
const TRIALS = Math.max(1, Number(process.env.TFB_TRIALS ?? 5))
const COOLDOWN_MS = Math.max(0, Number(process.env.TFB_COOLDOWN_MS ?? 3000))
const SCENARIO_COOLDOWN_MS = Math.max(0, Number(process.env.TFB_SCENARIO_COOLDOWN_MS ?? 750))
const CLIENT_PREF = (process.env.TFB_CLIENT ?? "auto").toLowerCase()

const PLAINTEXT_REQ = "GET /plaintext HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n"
const JSON_REQ = "GET /json HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n"
const PARAMS_QUERY_REQ =
  "GET /users/42?name=ada HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n"
const POST_BODY = '{"name":"Ada","role":"admin"}'
const JSON_POST_REQ = `POST /users HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${POST_BODY.length}\r\nConnection: keep-alive\r\n\r\n${POST_BODY}`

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
    "node_modules/h3/package.json",
    "node_modules/fastify/package.json",
    "node_modules/koa/package.json",
    "node_modules/@koa/router/package.json",
    "node_modules/@koa/bodyparser/package.json",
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
      "Installing Elysia, Hono, h3, Fastify, Koa, Express, and NestJS into isolated temp dir...",
    )
    await writeFile(
      join(DEPS_DIR, "package.json"),
      JSON.stringify({
        name: "hyper-tfb-deps",
        private: true,
        dependencies: {
          elysia: "1.4.34",
          hono: "5.0.5",
          h3: "2.0.0-beta.5",
          fastify: "5.12.10",
          koa: "3.3.1",
          "@koa/router": "16.0.0",
          "@koa/bodyparser": "6.1.0",
          express: "5.3.0",
          "@nestjs/core": "12.7.6",
          "@nestjs/common": "12.7.6",
          "@nestjs/platform-express": "12.7.6",
          "reflect-metadata": "0.2.2",
          rxjs: "7.8.2",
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
        dependencies: { elysia: "2.0.0-rc.13" },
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
  readonly bundleKb: number | null
}

async function measureBundleKb(
  id: string,
  entryFile: string,
  target: "bun" | "node",
  externals: readonly string[] = [],
): Promise<number> {
  const outFile = join(BINS_DIR, `${id}.bundle.js`)
  const args = [
    "bun",
    "build",
    "--minify",
    `--target=${target}`,
    `--outfile=${outFile}`,
    ...externals.flatMap((e) => ["--external", e]),
    entryFile,
  ]
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
  if ((await proc.exited) !== 0) {
    throw new Error(`bun build bundle failed for ${id}:\n${await new Response(proc.stderr).text()}`)
  }
  return bundleSizeKb(outFile)
}

async function bundleSizeKb(file: string): Promise<number> {
  const info = await stat(file)
  return Math.round((info.size / 1024) * 10) / 10
}

async function measureRssMb(procs: readonly ReturnType<typeof Bun.spawn>[]): Promise<number> {
  let totalKb = 0
  for (const p of procs) {
    const out = Bun.spawn(["ps", "-o", "rss=", "-p", String(p.pid)], {
      stdout: "pipe",
      stderr: "pipe",
    })
    const text = (await new Response(out.stdout).text()).trim()
    await out.exited
    const kb = Number.parseInt(text, 10)
    if (Number.isFinite(kb) && kb > 0) totalKb += kb
  }
  return Math.round((totalKb / 1024) * 10) / 10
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

async function generateCompetitors(
  nodeBin: string,
  onlySet: ReadonlySet<string> | null = null,
): Promise<FrameworkSpec[]> {
  // 1. Hyper — default configuration (Bun 1.5 AOT)
  const hyperFile = join(APPS_DIR, "hyper.ts")
  await writeFile(
    hyperFile,
    `
import { app, route } from ${JSON.stringify(CORE_INDEX)}
const PORT = Number(process.env.PORT ?? 0)
const api = app({
  routes: [
    route.get("/plaintext").handle(() => "Hello, World!"),
    route.get("/json").handle(() => ({ message: "Hello, World!" })),
    route.get("/users/:id").handle(({ params, query }) => ({ id: params.id, name: (query as Record<string, string>).name })),
    route.post("/users").handle(({ body }) => {
      const b = body as { name?: string; role?: string }
      return { ok: true, name: b.name, role: b.role }
    }),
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
  const hyperHello = join(APPS_DIR, "hyper.hello.ts")
  await writeFile(
    hyperHello,
    `
import { app, route } from ${JSON.stringify(CORE_INDEX)}
const api = app({ routes: [route.get("/").handle(() => "Hello, World!")] })
export default api
`,
  )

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

  if (onlySet && [...onlySet].every((id) => id === "hyper-aot")) {
    const hyperBundleKb = await measureBundleKb("hyper-aot", hyperHello, "bun")
    return [
      {
        id: "hyper-aot",
        name: "Hyper",
        runtime: "Bun AOT",
        cmd: [hyperBin],
        bundleKb: hyperBundleKb,
      },
    ]
  }

  // 2. Elysia (Bun 1.5 AOT)
  const elysiaFile = join(DEPS_DIR, "elysia-app.ts")
  await writeFile(
    elysiaFile,
    `
import { Elysia } from "elysia"
const PORT = Number(process.env.PORT ?? 0)
const server = new Elysia()
  .get("/plaintext", () => "Hello, World!")
  .get("/json", () => ({ message: "Hello, World!" }))
  .get("/users/:id", ({ params, query }) => ({ id: params.id, name: query.name }))
  .post("/users", ({ body }) => {
    const b = body as { name?: string; role?: string }
    return { ok: true, name: b.name, role: b.role }
  })
  .listen({ port: PORT, hostname: "127.0.0.1" })
console.log("READY:" + server.server!.port)
`,
  )
  const elysiaHello = join(DEPS_DIR, "elysia.hello.ts")
  await writeFile(
    elysiaHello,
    `import { Elysia } from "elysia"\nexport default new Elysia().get("/", () => "Hello, World!")\n`,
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

  // 2b. Elysia v2 RC (built with its official Bun AOT plugin)
  const elysiaV2Dir = join(DEPS_DIR, "elysia-v2")
  const elysiaV2File = join(elysiaV2Dir, "elysia-v2-app.ts")
  await writeFile(
    elysiaV2File,
    `
import { Elysia } from "elysia"
const PORT = Number(process.env.PORT ?? 0)
export const app = new Elysia()
  .get("/plaintext", () => "Hello, World!")
  .get("/json", () => ({ message: "Hello, World!" }))
  .get("/users/:id", ({ params, query }) => ({ id: params.id, name: query.name }))
  .post("/users", ({ body }) => {
    const b = body as { name?: string; role?: string }
    return { ok: true, name: b.name, role: b.role }
  })

// The AOT plugin imports this module at build time.
if (import.meta.main) {
  app.listen({ port: PORT, hostname: "127.0.0.1" })
  console.log("READY:" + app.server!.port)
}
`,
  )
  const elysiaV2Hello = join(elysiaV2Dir, "elysia-v2.hello.ts")
  await writeFile(
    elysiaV2Hello,
    `import { Elysia } from "elysia"\nexport default new Elysia().get("/", () => "Hello, World!")\n`,
  )
  const elysiaV2Bin = join(BINS_DIR, "elysia-v2-aot")
  const elysiaV2Bundle = join(BINS_DIR, "elysia-v2.bundle.js")
  const elysiaV2Build = join(elysiaV2Dir, "build.ts")
  await writeFile(
    elysiaV2Build,
    `
import { aot } from "elysia/plugin/aot/bun"
const server = await Bun.build({
  entrypoints: [${JSON.stringify(elysiaV2File)}],
  compile: { outfile: ${JSON.stringify(elysiaV2Bin)}, aot: true, trim: true },
  minify: { whitespace: true, syntax: true },
  target: "bun",
  plugins: [aot(${JSON.stringify(elysiaV2File)}, { target: "bun" })],
})
const hello = await Bun.build({
  entrypoints: [${JSON.stringify(elysiaV2Hello)}],
  minify: true,
  target: "bun",
  plugins: [aot(${JSON.stringify(elysiaV2Hello)}, { target: "bun" })],
})
if (!server.success || !hello.success) process.exit(1)
await Bun.write(${JSON.stringify(elysiaV2Bundle)}, hello.outputs[0]!)
process.exit(0)
`,
  )
  console.log("Compiling Elysia v2 RC with its AOT plugin...")
  const elysiaV2Compile = Bun.spawn(["bun", "run", elysiaV2Build], {
    cwd: elysiaV2Dir,
    stdout: "pipe",
    stderr: "pipe",
  })
  if ((await elysiaV2Compile.exited) !== 0) {
    throw new Error(
      `bun compile elysia-v2 failed:\n${await new Response(elysiaV2Compile.stderr).text()}`,
    )
  }

  // 3. Hono (Bun 1.5 AOT)
  const honoFile = join(DEPS_DIR, "hono-app.ts")
  await writeFile(
    honoFile,
    `
import { Hono } from "hono"
const PORT = Number(process.env.PORT ?? 0)
const h = new Hono()
h.get("/plaintext", (c) => c.text("Hello, World!"))
h.get("/json", (c) => c.json({ message: "Hello, World!" }))
h.get("/users/:id", (c) => c.json({ id: c.req.param("id"), name: c.req.query("name") }))
h.post("/users", async (c) => {
  const body = (await c.req.json()) as { name?: string; role?: string }
  return c.json({ ok: true, name: body.name, role: body.role })
})
const server = Bun.serve({ port: PORT, hostname: "127.0.0.1", fetch: h.fetch })
console.log("READY:" + server.port)
`,
  )
  const honoHello = join(DEPS_DIR, "hono.hello.ts")
  await writeFile(
    honoHello,
    `import { Hono } from "hono"\nconst h = new Hono()\nh.get("/", (c) => c.text("Hello, World!"))\nexport default h\n`,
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

  // 3b. h3 v2 (Bun 1.5 AOT)
  const h3File = join(DEPS_DIR, "h3-app.ts")
  await writeFile(
    h3File,
    `
import { H3, getQuery, readBody } from "h3"
const PORT = Number(process.env.PORT ?? 0)
const h = new H3()
h.get("/plaintext", () => "Hello, World!")
h.get("/json", () => ({ message: "Hello, World!" }))
h.get("/users/:id", (event) => ({ id: event.context.params?.id, name: getQuery(event).name }))
h.post("/users", async (event) => {
  const body = (await readBody(event)) as { name?: string; role?: string }
  return { ok: true, name: body?.name, role: body?.role }
})
const server = Bun.serve({ port: PORT, hostname: "127.0.0.1", fetch: h.fetch })
console.log("READY:" + server.port)
`,
  )
  const h3Hello = join(DEPS_DIR, "h3.hello.ts")
  await writeFile(
    h3Hello,
    `import { H3 } from "h3"\nconst h = new H3()\nh.get("/", () => "Hello, World!")\nexport default h\n`,
  )
  const h3Bin = join(BINS_DIR, "h3-aot")
  console.log("Compiling h3 with Bun 1.5 AOT (`bun compile --production --trim`)...")
  const h3Compile = Bun.spawn(
    ["bun", "compile", "--production", "--trim", `--outfile=${h3Bin}`, h3File],
    { stdout: "pipe", stderr: "pipe" },
  )
  if ((await h3Compile.exited) !== 0) {
    throw new Error(`bun compile h3 failed:\n${await new Response(h3Compile.stderr).text()}`)
  }

  // 4. Fastify (Node.js)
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
app.get("/users/:id", (req, reply) => {
  reply.send({ id: req.params.id, name: req.query.name })
})
app.post("/users", (req, reply) => {
  reply.send({ ok: true, name: req.body.name, role: req.body.role })
})
const addr = await app.listen({ port: Number(process.env.PORT ?? 0), host: "127.0.0.1" })
const port = new URL(addr).port
console.log("READY:" + port)
`,
  )
  const fastifyHello = join(APPS_DIR, "fastify.hello.mjs")
  await writeFile(
    fastifyHello,
    `import Fastify from "fastify"\nconst app = Fastify()\napp.get("/", () => "Hello, World!")\nexport default app\n`,
  )

  // 5. Koa (Node.js)
  const koaFile = join(APPS_DIR, "koa.mjs")
  await writeFile(
    koaFile,
    `
import Koa from "koa"
import Router from "@koa/router"
import { bodyParser } from "@koa/bodyparser"
const app = new Koa()
const router = new Router()
router.get("/plaintext", (ctx) => {
  ctx.type = "text/plain; charset=utf-8"
  ctx.body = "Hello, World!"
})
router.get("/json", (ctx) => {
  ctx.body = { message: "Hello, World!" }
})
router.get("/users/:id", (ctx) => {
  ctx.body = { id: ctx.params.id, name: ctx.query.name }
})
router.post("/users", bodyParser(), (ctx) => {
  ctx.body = { ok: true, name: ctx.request.body.name, role: ctx.request.body.role }
})
app.use(router.routes())
const srv = app.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
  console.log("READY:" + srv.address().port)
})
`,
  )
  const koaHello = join(APPS_DIR, "koa.hello.mjs")
  await writeFile(
    koaHello,
    `import Koa from "koa"\nconst app = new Koa()\napp.use((ctx) => { ctx.body = "Hello, World!" })\nexport default app\n`,
  )

  // 6. Express (Node.js)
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
app.get("/users/:id", (req, res) => {
  res.json({ id: req.params.id, name: req.query.name })
})
app.post("/users", express.json(), (req, res) => {
  res.json({ ok: true, name: req.body.name, role: req.body.role })
})
const srv = app.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
  console.log("READY:" + srv.address().port)
})
`,
  )
  const expressHello = join(APPS_DIR, "express.hello.mjs")
  await writeFile(
    expressHello,
    `import express from "express"\nconst app = express()\napp.get("/", (_req, res) => res.send("Hello, World!"))\nexport default app\n`,
  )

  // 7. NestJS (Node.js — @nestjs/core + @nestjs/platform-express)
  const nestFile = join(APPS_DIR, "nest.mjs")
  await writeFile(
    nestFile,
    `
import "reflect-metadata"
import { Body, Controller, Get, Header, HttpCode, Module, Param, Post, Query } from "@nestjs/common"
import { NestFactory } from "@nestjs/core"

class AppController {
  plaintext() {
    return "Hello, World!"
  }
  json() {
    return { message: "Hello, World!" }
  }
  getUser(id, name) {
    return { id, name }
  }
  createUser(body) {
    return { ok: true, name: body.name, role: body.role }
  }
}
Controller()(AppController)
Get("plaintext")(AppController.prototype, "plaintext", Object.getOwnPropertyDescriptor(AppController.prototype, "plaintext"))
Header("Content-Type", "text/plain")(AppController.prototype, "plaintext", Object.getOwnPropertyDescriptor(AppController.prototype, "plaintext"))
Get("json")(AppController.prototype, "json", Object.getOwnPropertyDescriptor(AppController.prototype, "json"))
Get("users/:id")(AppController.prototype, "getUser", Object.getOwnPropertyDescriptor(AppController.prototype, "getUser"))
Param("id")(AppController.prototype, "getUser", 0)
Query("name")(AppController.prototype, "getUser", 1)
Post("users")(AppController.prototype, "createUser", Object.getOwnPropertyDescriptor(AppController.prototype, "createUser"))
HttpCode(200)(AppController.prototype, "createUser", Object.getOwnPropertyDescriptor(AppController.prototype, "createUser"))
Body()(AppController.prototype, "createUser", 0)

class AppModule {}
Module({ controllers: [AppController] })(AppModule)

const app = await NestFactory.create(AppModule, { logger: false })
await app.listen(Number(process.env.PORT ?? 0), "127.0.0.1")
const srv = app.getHttpServer()
console.log("READY:" + srv.address().port)
`,
  )
  const nestHello = join(APPS_DIR, "nest.hello.mjs")
  await writeFile(
    nestHello,
    `
import "reflect-metadata"
import { Controller, Get, Module } from "@nestjs/common"
import { NestFactory } from "@nestjs/core"
class C { hi() { return "Hello, World!" } }
Controller()(C)
Get()(C.prototype, "hi", Object.getOwnPropertyDescriptor(C.prototype, "hi"))
class M {}
Module({ controllers: [C] })(M)
export const start = () => NestFactory.create(M, { logger: false })
`,
  )

  console.log("Measuring minified Hello World JS bundle sizes...")
  const [
    hyperBundleKb,
    elysiaV2BundleKb,
    elysiaBundleKb,
    honoBundleKb,
    h3BundleKb,
    fastifyBundleKb,
    koaBundleKb,
    expressBundleKb,
    nestBundleKb,
  ] = await Promise.all([
    measureBundleKb("hyper-aot", hyperHello, "bun"),
    bundleSizeKb(elysiaV2Bundle),
    measureBundleKb("elysia", elysiaHello, "bun"),
    measureBundleKb("hono", honoHello, "bun"),
    measureBundleKb("h3", h3Hello, "bun"),
    measureBundleKb("fastify", fastifyHello, "node"),
    measureBundleKb("koa", koaHello, "node"),
    measureBundleKb("express", expressHello, "node"),
    measureBundleKb("nest", nestHello, "node", [
      "@nestjs/microservices",
      "@nestjs/microservices/*",
      "@nestjs/websockets",
      "@nestjs/websockets/*",
      "@fastify/static",
      "class-transformer",
      "class-transformer/*",
      "class-validator",
    ]),
  ])

  const specs: FrameworkSpec[] = [
    {
      id: "hyper-aot",
      name: "Hyper",
      runtime: "Bun AOT",
      cmd: [hyperBin],
      bundleKb: hyperBundleKb,
    },
    {
      id: "elysia-v2",
      name: "Elysia v2 RC",
      runtime: "Bun AOT",
      cmd: [elysiaV2Bin],
      bundleKb: elysiaV2BundleKb,
    },
    {
      id: "elysia",
      name: "Elysia",
      runtime: "Bun AOT",
      cmd: [elysiaBin],
      bundleKb: elysiaBundleKb,
    },
    { id: "hono", name: "Hono", runtime: "Bun AOT", cmd: [honoBin], bundleKb: honoBundleKb },
    { id: "h3", name: "h3", runtime: "Bun AOT", cmd: [h3Bin], bundleKb: h3BundleKb },
    {
      id: "fastify",
      name: "Fastify",
      runtime: "Node",
      cmd: [nodeBin, fastifyFile],
      cwd: DEPS_DIR,
      bundleKb: fastifyBundleKb,
    },
    {
      id: "koa",
      name: "Koa",
      runtime: "Node",
      cmd: [nodeBin, koaFile],
      cwd: DEPS_DIR,
      bundleKb: koaBundleKb,
    },
    {
      id: "express",
      name: "Express",
      runtime: "Node",
      cmd: [nodeBin, expressFile],
      cwd: DEPS_DIR,
      bundleKb: expressBundleKb,
    },
    {
      id: "nest",
      name: "Nest",
      runtime: "Node",
      cmd: [nodeBin, nestFile],
      cwd: DEPS_DIR,
      bundleKb: nestBundleKb,
    },
  ]

  // 8. Gin (Go — release mode, GOMAXPROCS=1 per worker for 1-worker parity)
  const goBin = await whichBin("go")
  if (goBin) {
    const ginDir = join(APPS_DIR, "gin-app")
    const ginBin = join(BINS_DIR, "gin-tfb-v2")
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

type UserOut struct {
	ID   string \`json:"id"\`
	Name string \`json:"name"\`
}

type CreateUserIn struct {
	Name string \`json:"name"\`
	Role string \`json:"role"\`
}

type CreateUserOut struct {
	OK   bool   \`json:"ok"\`
	Name string \`json:"name"\`
	Role string \`json:"role"\`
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
	r.GET("/users/:id", func(c *gin.Context) {
		c.JSON(http.StatusOK, UserOut{ID: c.Param("id"), Name: c.Query("name")})
	})
	r.POST("/users", func(c *gin.Context) {
		var body CreateUserIn
		_ = c.ShouldBindJSON(&body)
		c.JSON(http.StatusOK, CreateUserOut{OK: true, Name: body.Name, Role: body.Role})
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
      bundleKb: null,
    })

    // 8b. Echo (Go — release binary, GOMAXPROCS=1 per worker for 1-worker parity)
    const echoDir = join(APPS_DIR, "echo-app")
    const echoBin = join(BINS_DIR, "echo-tfb-v2")
    await mkdir(echoDir, { recursive: true })
    await writeFile(
      join(echoDir, "main.go"),
      `package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"

	"github.com/labstack/echo/v4"
)

type Message struct {
	Message string \`json:"message"\`
}

type UserOut struct {
	ID   string \`json:"id"\`
	Name string \`json:"name"\`
}

type CreateUserIn struct {
	Name string \`json:"name"\`
	Role string \`json:"role"\`
}

type CreateUserOut struct {
	OK   bool   \`json:"ok"\`
	Name string \`json:"name"\`
	Role string \`json:"role"\`
}

func main() {
	e := echo.New()
	e.HideBanner = true
	e.HidePort = true
	e.GET("/plaintext", func(c echo.Context) error {
		return c.String(http.StatusOK, "Hello, World!")
	})
	e.GET("/json", func(c echo.Context) error {
		return c.JSON(http.StatusOK, Message{Message: "Hello, World!"})
	})
	e.GET("/users/:id", func(c echo.Context) error {
		return c.JSON(http.StatusOK, UserOut{ID: c.Param("id"), Name: c.QueryParam("name")})
	})
	e.POST("/users", func(c echo.Context) error {
		var body CreateUserIn
		_ = json.NewDecoder(c.Request().Body).Decode(&body)
		return c.JSON(http.StatusOK, CreateUserOut{OK: true, Name: body.Name, Role: body.Role})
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
	_ = http.Serve(ln, e)
}
`,
    )
    if (!(await exists(echoBin))) {
      console.log("Compiling Echo (Go) with `go build`...")
      if (!(await exists(join(echoDir, "go.mod")))) {
        const initProc = Bun.spawn([goBin, "mod", "init", "echo-tfb"], {
          cwd: echoDir,
          stdout: "pipe",
          stderr: "pipe",
        })
        if ((await initProc.exited) !== 0) {
          throw new Error(`go mod init echo failed:\n${await new Response(initProc.stderr).text()}`)
        }
        const getProc = Bun.spawn([goBin, "get", "github.com/labstack/echo/v4@latest"], {
          cwd: echoDir,
          stdout: "pipe",
          stderr: "pipe",
        })
        if ((await getProc.exited) !== 0) {
          throw new Error(`go get echo failed:\n${await new Response(getProc.stderr).text()}`)
        }
      }
      const buildProc = Bun.spawn([goBin, "build", "-o", echoBin, "."], {
        cwd: echoDir,
        stdout: "pipe",
        stderr: "pipe",
      })
      if ((await buildProc.exited) !== 0) {
        throw new Error(`go build echo failed:\n${await new Response(buildProc.stderr).text()}`)
      }
    }
    specs.push({
      id: "echo",
      name: "Echo",
      runtime: "Go",
      cmd: [echoBin],
      env: { GOMAXPROCS: "1" },
      bundleKb: null,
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
use Illuminate\\Http\\Request;
use Illuminate\\Support\\Facades\\Route;

Route::get('/plaintext', fn () => response('Hello, World!', 200, ['Content-Type' => 'text/plain']));
Route::get('/json', fn () => response()->json(['message' => 'Hello, World!']));
Route::get('/users/{id}', fn (Request $request, string $id) => response()->json(['id' => $id, 'name' => $request->query('name')]));
Route::post('/users', fn (Request $request) => response()->json(['ok' => true, 'name' => $request->input('name'), 'role' => $request->input('role')]));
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
      bundleKb: null,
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
  const pq = await fetch(`http://127.0.0.1:${port}/users/42?name=ada`)
  const pqType = pq.headers.get("content-type")?.toLowerCase() ?? ""
  const pqBody = (await pq.json()) as { id?: string; name?: string }
  if (
    pq.status !== 200 ||
    !pqType.includes("application/json") ||
    pqBody.id !== "42" ||
    pqBody.name !== "ada"
  ) {
    throw new Error(
      `${spec.name} /users/:id failed: status=${pq.status} type=${JSON.stringify(pqType)} body=${JSON.stringify(pqBody)}`,
    )
  }
  const jp = await fetch(`http://127.0.0.1:${port}/users`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: POST_BODY,
  })
  const jpType = jp.headers.get("content-type")?.toLowerCase() ?? ""
  const jpBody = (await jp.json()) as { ok?: boolean; name?: string; role?: string }
  if (
    jp.status !== 200 ||
    !jpType.includes("application/json") ||
    jpBody.ok !== true ||
    jpBody.name !== "Ada" ||
    jpBody.role !== "admin"
  ) {
    throw new Error(
      `${spec.name} POST /users failed: status=${jp.status} type=${JSON.stringify(jpType)} body=${JSON.stringify(jpBody)}`,
    )
  }
}

function shuffle<T>(items: readonly T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

async function readVersions(): Promise<Record<string, string>> {
  const versions: Record<string, string> = {}
  const packages: Record<string, string> = {
    elysia: "node_modules/elysia",
    "elysia-v2": "elysia-v2/node_modules/elysia",
    hono: "node_modules/hono",
    h3: "node_modules/h3",
    fastify: "node_modules/fastify",
    koa: "node_modules/koa",
    express: "node_modules/express",
    nest: "node_modules/@nestjs/core",
  }
  for (const [id, dir] of Object.entries(packages)) {
    const file = Bun.file(join(DEPS_DIR, dir, "package.json"))
    if (await file.exists()) {
      const pkg = (await file.json()) as { version?: string }
      if (pkg.version) versions[id] = pkg.version
    }
  }
  const git = Bun.spawn(["git", "rev-parse", "HEAD"], {
    cwd: WORKSPACE,
    stdout: "pipe",
    stderr: "pipe",
  })
  const sha = (await new Response(git.stdout).text()).trim()
  if ((await git.exited) === 0 && sha) versions.hyper = sha
  return versions
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
}

function medianFloat(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const raw = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  return Math.round(raw * 1000) / 1000
}

interface LoadSample {
  readonly rps: number
  readonly p50Ms: number
  readonly p99Ms: number
}

interface ScenarioSpec {
  readonly rawReq: string
  readonly path: string
  readonly method: "GET" | "POST"
  readonly body?: string
  readonly pipeline: number
}

async function runBombardierLoad(
  bombardierBin: string,
  port: number,
  scenario: ScenarioSpec,
): Promise<LoadSample> {
  const durationSec = Math.max(1, Math.round(DURATION_MS / 1000))
  const runOnce = async (sec: number) => {
    const args = [
      bombardierBin,
      "--fasthttp",
      "-c",
      String(TOTAL_CONNS),
      "-d",
      `${sec}s`,
      "-l",
      "-p",
      "r",
      "-o",
      "json",
    ]
    if (scenario.method === "POST") {
      args.push("-m", "POST", "-H", "Content-Type: application/json", "-b", scenario.body ?? "")
    }
    args.push(`http://127.0.0.1:${port}${scenario.path}`)
    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
    const out = (await new Response(proc.stdout).text()).trim()
    const code = await proc.exited
    if (code !== 0) {
      throw new Error(`bombardier exited ${code}: ${await new Response(proc.stderr).text()}`)
    }
    return JSON.parse(out) as {
      result: {
        req1xx: number
        req2xx: number
        req3xx: number
        req4xx: number
        req5xx: number
        others: number
        rps: { mean: number }
        latency: { percentiles: { "50": number; "99": number } }
      }
    }
  }

  if (WARMUP_MS > 0) {
    await runOnce(Math.max(1, Math.round(WARMUP_MS / 1000)))
  }
  const parsed = await runOnce(durationSec)
  const r = parsed.result
  const total = r.req1xx + r.req2xx + r.req3xx + r.req4xx + r.req5xx + r.others
  const non2xx = total - r.req2xx
  if (total === 0 || non2xx > 0) {
    throw new Error(
      `invalid bombardier run on ${scenario.method} ${scenario.path}: ${r.req2xx}/${total} 2xx (${non2xx} non-2xx)`,
    )
  }
  return {
    rps: Math.round(r.rps.mean),
    // bombardier reports latency percentiles in microseconds
    p50Ms: Math.round((r.latency.percentiles["50"] / 1000) * 1000) / 1000,
    p99Ms: Math.round((r.latency.percentiles["99"] / 1000) * 1000) / 1000,
  }
}

async function runDistributedLoad(
  ports: readonly number[],
  scenario: ScenarioSpec,
  bombardierBin: string | null,
): Promise<LoadSample> {
  if (bombardierBin !== null && scenario.pipeline === 1 && ports.length === 1) {
    return runBombardierLoad(bombardierBin, ports[0]!, scenario)
  }

  const connsPerWorker = Math.max(1, Math.floor(TOTAL_CONNS / LOAD_WORKERS))
  const workers = Array.from({ length: LOAD_WORKERS }, () =>
    Bun.spawn(["bun", "run", import.meta.path], {
      env: {
        ...process.env,
        TFB_LOAD_WORKER: "1",
        TFB_PORTS: ports.join(","),
        TFB_RAW_REQ: scenario.rawReq,
        TFB_CONNS: String(connsPerWorker),
        TFB_PIPELINE: String(scenario.pipeline),
        TFB_DURATION_MS: String(DURATION_MS),
        TFB_WARMUP_MS: String(WARMUP_MS),
      },
      stdout: "pipe",
      stderr: "pipe",
    }),
  )

  let totalRps = 0
  const p50s: number[] = []
  const p99s: number[] = []
  for (const w of workers) {
    const out = (await new Response(w.stdout).text()).trim()
    const code = await w.exited
    if (code !== 0) {
      throw new Error(`load worker exited ${code}: ${await new Response(w.stderr).text()}`)
    }
    const parsed = JSON.parse(out) as {
      completed: number
      elapsedSec: number
      p50Ms: number
      p99Ms: number
    }
    totalRps += parsed.completed / parsed.elapsedSec
    p50s.push(parsed.p50Ms)
    p99s.push(parsed.p99Ms)
  }
  return {
    rps: Math.round(totalRps),
    p50Ms: medianFloat(p50s),
    p99Ms: medianFloat(p99s),
  }
}

interface Samples {
  plaintext: number[]
  json: number[]
  paramsQuery: number[]
  jsonPost: number[]
  memoryMb: number[]
  jsonP50Ms: number[]
  jsonP99Ms: number[]
  paramsQueryP50Ms: number[]
  paramsQueryP99Ms: number[]
  jsonPostP50Ms: number[]
  jsonPostP99Ms: number[]
}

interface TfbResult {
  readonly id: string
  readonly name: string
  readonly runtime: string
  readonly plaintextRps: number
  readonly jsonRps: number
  readonly paramsQueryRps: number
  readonly jsonPostRps: number
  readonly realWorldRps: number
  readonly memoryMb: number
  readonly bundleKb: number | null
  readonly latencyMs: {
    readonly jsonP50: number
    readonly jsonP99: number
    readonly paramsQueryP50: number
    readonly paramsQueryP99: number
    readonly jsonPostP50: number
    readonly jsonPostP99: number
  }
  readonly samples: {
    readonly plaintext: number[]
    readonly json: number[]
    readonly paramsQuery: number[]
    readonly jsonPost: number[]
    readonly memoryMb: number[]
  }
}

const SCENARIOS = {
  plaintext: {
    rawReq: PLAINTEXT_REQ,
    path: "/plaintext",
    method: "GET",
    pipeline: 16,
  } satisfies ScenarioSpec,
  json: {
    rawReq: JSON_REQ,
    path: "/json",
    method: "GET",
    pipeline: 1,
  } satisfies ScenarioSpec,
  paramsQuery: {
    rawReq: PARAMS_QUERY_REQ,
    path: "/users/42?name=ada",
    method: "GET",
    pipeline: 1,
  } satisfies ScenarioSpec,
  jsonPost: {
    rawReq: JSON_POST_REQ,
    path: "/users",
    method: "POST",
    body: POST_BODY,
    pipeline: 1,
  } satisfies ScenarioSpec,
}

async function main(): Promise<void> {
  const { bin: nodeBin, version: nodeVersion } = await resolveRealNode()
  const detectedBombardier = await whichBin("bombardier")
  if (CLIENT_PREF === "bombardier" && detectedBombardier === null) {
    throw new Error("TFB_CLIENT=bombardier requested, but `bombardier` was not found on PATH")
  }
  const bombardierBin =
    CLIENT_PREF === "bombardier" && SERVER_WORKERS === 1 ? detectedBombardier : null
  const activeClient = bombardierBin !== null ? "bombardier (p=1) + bun-tcp (p=16)" : "bun-tcp"

  console.log(
    `Framework Benchmark Suite — Bun ${Bun.version} vs Node ${nodeVersion} (${process.platform}/${process.arch}, ${CPU_CORES} cores)`,
  )
  console.log(
    `Config: ${SERVER_WORKERS} server workers | ${LOAD_WORKERS} load workers | client=${activeClient} | ${TOTAL_CONNS} conns | Plaintext p=16, JSON/Params/Post p=1 | ${TRIALS} shuffled trials × ${DURATION_MS}ms | cooldown ${COOLDOWN_MS}ms (${SCENARIO_COOLDOWN_MS}ms/scenario)\n`,
  )

  const onlySet = process.env.TFB_ONLY
    ? new Set(process.env.TFB_ONLY.split(",").map((s) => s.trim()))
    : null
  if (!onlySet || ![...onlySet].every((id) => id === "hyper-aot")) {
    await ensureDeps()
  } else {
    await mkdir(APPS_DIR, { recursive: true })
    await mkdir(BINS_DIR, { recursive: true })
  }
  const allSpecs = await generateCompetitors(nodeBin, onlySet)
  const specs = onlySet ? allSpecs.filter((s) => onlySet.has(s.id)) : allSpecs

  // Let CPU thermals settle after AOT compilation / build steps before the first target.
  if (COOLDOWN_MS > 0) {
    process.stdout.write(`Cooling down CPU for ${COOLDOWN_MS}ms after compilation...\n`)
    await Bun.sleep(COOLDOWN_MS)
  }

  const runs = specs.map((spec): { spec: FrameworkSpec; samples: Samples } => ({
    spec,
    samples: {
      plaintext: [],
      json: [],
      paramsQuery: [],
      jsonPost: [],
      memoryMb: [],
      jsonP50Ms: [],
      jsonP99Ms: [],
      paramsQueryP50Ms: [],
      paramsQueryP99Ms: [],
      jsonPostP50Ms: [],
      jsonPostP99Ms: [],
    },
  }))

  let firstRun = true
  for (let trial = 1; trial <= TRIALS; trial++) {
    for (const { spec, samples } of shuffle(runs)) {
      if (!firstRun && COOLDOWN_MS > 0) await Bun.sleep(COOLDOWN_MS)
      firstRun = false
      process.stdout.write(`[${trial}/${TRIALS}] ${spec.name} (${spec.runtime})... `)
      const { procs, ports } = await spawnWorkerPool(spec, SERVER_WORKERS)
      try {
        await verifyEndpoints(spec, ports[0]!)
        const plain = await runDistributedLoad(ports, SCENARIOS.plaintext, bombardierBin)
        samples.plaintext.push(plain.rps)
        if (SCENARIO_COOLDOWN_MS > 0) await Bun.sleep(SCENARIO_COOLDOWN_MS)

        const js = await runDistributedLoad(ports, SCENARIOS.json, bombardierBin)
        samples.json.push(js.rps)
        samples.jsonP50Ms.push(js.p50Ms)
        samples.jsonP99Ms.push(js.p99Ms)
        if (SCENARIO_COOLDOWN_MS > 0) await Bun.sleep(SCENARIO_COOLDOWN_MS)

        const pq = await runDistributedLoad(ports, SCENARIOS.paramsQuery, bombardierBin)
        samples.paramsQuery.push(pq.rps)
        samples.paramsQueryP50Ms.push(pq.p50Ms)
        samples.paramsQueryP99Ms.push(pq.p99Ms)
        if (SCENARIO_COOLDOWN_MS > 0) await Bun.sleep(SCENARIO_COOLDOWN_MS)

        const jp = await runDistributedLoad(ports, SCENARIOS.jsonPost, bombardierBin)
        samples.jsonPost.push(jp.rps)
        samples.jsonPostP50Ms.push(jp.p50Ms)
        samples.jsonPostP99Ms.push(jp.p99Ms)

        const rss = await measureRssMb(procs)
        samples.memoryMb.push(rss)
        console.log(
          `Plain(p16): ${plain.rps.toLocaleString()} | JSON: ${js.rps.toLocaleString()} (p99 ${js.p99Ms}ms) | Params: ${pq.rps.toLocaleString()} | POST: ${jp.rps.toLocaleString()} req/s | RSS: ${rss} MB`,
        )
      } finally {
        for (const p of procs) p.kill()
        await Promise.all(procs.map((p) => p.exited))
      }
    }
  }

  const results: TfbResult[] = runs.map(({ spec, samples }) => {
    const plaintextRps = median(samples.plaintext)
    const jsonRps = median(samples.json)
    const paramsQueryRps = median(samples.paramsQuery)
    const jsonPostRps = median(samples.jsonPost)
    return {
      id: spec.id,
      name: spec.name,
      runtime: spec.runtime,
      plaintextRps,
      jsonRps,
      paramsQueryRps,
      jsonPostRps,
      realWorldRps: Math.round((paramsQueryRps + jsonPostRps) / 2),
      memoryMb: Math.round(medianFloat(samples.memoryMb) * 10) / 10,
      bundleKb: spec.bundleKb,
      latencyMs: {
        jsonP50: medianFloat(samples.jsonP50Ms),
        jsonP99: medianFloat(samples.jsonP99Ms),
        paramsQueryP50: medianFloat(samples.paramsQueryP50Ms),
        paramsQueryP99: medianFloat(samples.paramsQueryP99Ms),
        jsonPostP50: medianFloat(samples.jsonPostP50Ms),
        jsonPostP99: medianFloat(samples.jsonPostP99Ms),
      },
      samples: {
        plaintext: samples.plaintext,
        json: samples.json,
        paramsQuery: samples.paramsQuery,
        jsonPost: samples.jsonPost,
        memoryMb: samples.memoryMb,
      },
    }
  })

  // Sort & display summary
  const byPlaintext = [...results].sort((a, b) => b.plaintextRps - a.plaintextRps)
  const hyper = results.find((r) => r.id === "hyper-aot")
  const express = results.find((r) => r.id === "express")
  const fastify = results.find((r) => r.id === "fastify")

  console.log(
    `\n=== Plaintext (GET /plaintext, c=${TOTAL_CONNS}, pipeline=16, median of ${TRIALS}) ===`,
  )
  for (const r of byPlaintext) {
    const barLen = Math.max(1, Math.round((r.plaintextRps / byPlaintext[0]!.plaintextRps) * 40))
    console.log(
      `${`${r.name} (${r.runtime})`.padEnd(28)} ${"█".repeat(barLen).padEnd(40)} ${r.plaintextRps.toLocaleString().padStart(12)} reqs/s`,
    )
  }

  const byJson = [...results].sort((a, b) => b.jsonRps - a.jsonRps)
  console.log(`\n=== JSON (GET /json, c=${TOTAL_CONNS}, pipeline=1, median of ${TRIALS}) ===`)
  for (const r of byJson) {
    const barLen = Math.max(1, Math.round((r.jsonRps / byJson[0]!.jsonRps) * 40))
    console.log(
      `${`${r.name} (${r.runtime})`.padEnd(28)} ${"█".repeat(barLen).padEnd(40)} ${r.jsonRps.toLocaleString().padStart(12)} reqs/s  (p50 ${r.latencyMs.jsonP50}ms, p99 ${r.latencyMs.jsonP99}ms)`,
    )
  }

  const byReal = [...results].sort((a, b) => b.realWorldRps - a.realWorldRps)
  console.log(
    `\n=== Params + POST avg (avg GET /users/:id?name & POST /users JSON, c=${TOTAL_CONNS}, p=1, median of ${TRIALS}) ===`,
  )
  for (const r of byReal) {
    const barLen = Math.max(1, Math.round((r.realWorldRps / byReal[0]!.realWorldRps) * 40))
    console.log(
      `${`${r.name} (${r.runtime})`.padEnd(28)} ${"█".repeat(barLen).padEnd(40)} ${r.realWorldRps.toLocaleString().padStart(12)} reqs/s`,
    )
  }

  const byMem = [...results].sort((a, b) => a.memoryMb - b.memoryMb)
  console.log(`\n=== Memory RSS after load (lower is better) ===`)
  for (const r of byMem) {
    console.log(`${`${r.name} (${r.runtime})`.padEnd(28)} ${`${r.memoryMb} MB`.padStart(10)}`)
  }

  const byBundle = results
    .filter((r) => r.bundleKb !== null)
    .sort((a, b) => a.bundleKb! - b.bundleKb!)
  console.log(`\n=== Minified Hello World JS Bundle (lower is better) ===`)
  for (const r of byBundle) {
    console.log(`${`${r.name} (${r.runtime})`.padEnd(28)} ${`${r.bundleKb} KB`.padStart(10)}`)
  }

  if (hyper && express && fastify) {
    console.log(
      `\nMultipliers (${hyper.name}, Plaintext p=16): ${(hyper.plaintextRps / express.plaintextRps).toFixed(1)}x Express | ${(hyper.plaintextRps / fastify.plaintextRps).toFixed(1)}x Fastify`,
    )
    console.log(
      `Multipliers (${hyper.name}, JSON):            ${(hyper.jsonRps / express.jsonRps).toFixed(1)}x Express | ${(hyper.jsonRps / fastify.jsonRps).toFixed(1)}x Fastify`,
    )
    console.log(
      `Multipliers (${hyper.name}, Params + POST):   ${(hyper.realWorldRps / express.realWorldRps).toFixed(1)}x Express | ${(hyper.realWorldRps / fastify.realWorldRps).toFixed(1)}x Fastify`,
    )
  }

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
    client: activeClient,
    connections: TOTAL_CONNS,
    durationMs: DURATION_MS,
    trials: TRIALS,
    versions: await readVersions(),
    results,
  }
  const outFile = join(outDir, "techempower.json")
  await writeFile(outFile, JSON.stringify(report, null, 2))
  console.log(`\nSaved benchmark report -> ${outFile}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
