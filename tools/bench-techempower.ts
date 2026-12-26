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
 *   - h3           (Bun 1.5 AOT via `bun compile --production --trim`, `h3@beta`)
 *   - Hamur        (Bun, `hamur build` production server)
 *   - Hamur        (Bun 1.5 AOT via `hamur build`, `bun-compile` preset)
 *   - Gin          (Go, release binary, GOMAXPROCS=1 per worker)
 *   - Echo         (Go, release binary, GOMAXPROCS=1 per worker)
 *   - Fastify      (Node.js)
 *   - Koa          (Node.js)
 *   - Express      (Node.js)
 *   - Nest         (Node.js, @nestjs/core + @nestjs/platform-express)
 *   - Laravel      (PHP, Laravel Octane + FrankenPHP + OPcache tracing JIT, 1 worker)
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
const COOLDOWN_MS = Math.max(0, Number(process.env.TFB_COOLDOWN_MS ?? 3000))
const SCENARIO_COOLDOWN_MS = Math.max(0, Number(process.env.TFB_SCENARIO_COOLDOWN_MS ?? 750))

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
          elysia: "latest",
          hono: "latest",
          h3: "beta",
          fastify: "latest",
          koa: "latest",
          "@koa/router": "latest",
          "@koa/bodyparser": "latest",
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

  // Install Hamur in its own isolated dir: `hamur build` builds app directories, not entry files.
  const hamurDir = join(DEPS_DIR, "hamur")
  if (!(await exists(join(hamurDir, "node_modules/hamur/package.json")))) {
    console.log("Installing Hamur into isolated temp dir...")
    await mkdir(hamurDir, { recursive: true })
    await writeFile(
      join(hamurDir, "package.json"),
      JSON.stringify({
        name: "hyper-tfb-hamur",
        private: true,
        type: "module",
        dependencies: { hamur: "latest", "@hamur/adapter-html": "latest" },
      }),
    )
    const proc = Bun.spawn(["bun", "install", "--no-progress"], {
      cwd: hamurDir,
      stdout: "pipe",
      stderr: "pipe",
    })
    if ((await proc.exited) !== 0) {
      throw new Error(`bun install hamur failed:\n${await new Response(proc.stderr).text()}`)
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
  const info = await stat(outFile)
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
  // 1. Hyper (Bun 1.5 AOT)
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
import { app, route, MINIMAL_SECURITY } from ${JSON.stringify(CORE_INDEX)}
const api = app({ security: MINIMAL_SECURITY, routes: [route.get("/").handle(() => "Hello, World!")] })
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

  // 1b. Hyper — default security (Bun 1.5 AOT)
  const hyperDefaultFile = join(APPS_DIR, "hyper-default.ts")
  await writeFile(
    hyperDefaultFile,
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
  const hyperDefaultHello = join(APPS_DIR, "hyper-default.hello.ts")
  await writeFile(
    hyperDefaultHello,
    `
import { app, route } from ${JSON.stringify(CORE_INDEX)}
const api = app({ routes: [route.get("/").handle(() => "Hello, World!")] })
export default api
`,
  )
  const hyperDefaultBin = join(BINS_DIR, "hyper-default")
  const compileDefaultProc = Bun.spawn(
    [
      "bun",
      "compile",
      "--production",
      "--trim",
      `--tsconfig-override=${resolve(WORKSPACE, "tsconfig.base.json")}`,
      `--outfile=${hyperDefaultBin}`,
      hyperDefaultFile,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  if ((await compileDefaultProc.exited) !== 0) {
    throw new Error(
      `bun compile (hyper-default) failed:\n${await new Response(compileDefaultProc.stderr).text()}`,
    )
  }

  if (onlySet && [...onlySet].every((id) => id === "hyper-aot" || id === "hyper-default")) {
    const [hyperBundleKb, hyperDefaultBundleKb] = await Promise.all([
      measureBundleKb("hyper-aot", hyperHello, "bun"),
      measureBundleKb("hyper-default", hyperDefaultHello, "bun"),
    ])
    return [
      {
        id: "hyper-aot",
        name: "Hyper (minimal)",
        runtime: "Bun AOT",
        cmd: [hyperBin],
        bundleKb: hyperBundleKb,
      },
      {
        id: "hyper-default",
        name: "Hyper",
        runtime: "Bun AOT",
        cmd: [hyperDefaultBin],
        bundleKb: hyperDefaultBundleKb,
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
  .get("/users/:id", ({ params, query }) => ({ id: params.id, name: query.name }))
  .post("/users", ({ body }) => {
    const b = body as { name?: string; role?: string }
    return { ok: true, name: b.name, role: b.role }
  })
  .listen({ port: PORT, hostname: "127.0.0.1" })
console.log("READY:" + server.server!.port)
`,
  )
  const elysiaV2Hello = join(elysiaV2Dir, "elysia-v2.hello.ts")
  await writeFile(
    elysiaV2Hello,
    `import { Elysia } from "elysia"\nexport default new Elysia().get("/", () => "Hello, World!")\n`,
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

  // 3c. Hamur (Bun — default `hamur build` output — and the same app as Bun 1.5 AOT)
  const hamurDir = join(DEPS_DIR, "hamur")
  await mkdir(join(hamurDir, "app/server"), { recursive: true })
  await writeFile(
    join(hamurDir, "app/hamur.config.ts"),
    `import { defineConfig } from "hamur"\nexport default defineConfig(() => ({ framework: "html" }))\n`,
  )
  await writeFile(
    join(hamurDir, "app/server/index.ts"),
    `export { plaintext, json, getUser, createUser } from "./handlers.ts"\n`,
  )
  await writeFile(
    join(hamurDir, "app/server/handlers.ts"),
    `
import { defineHandler, setHeader } from "hamur/server"
export const plaintext = defineHandler({
  route: "/plaintext",
  method: "GET",
  raw: true,
  handler(_, { event }) {
    setHeader(event, "content-type", "text/plain; charset=utf-8")
    return "Hello, World!"
  },
})
export const json = defineHandler({
  route: "/json",
  method: "GET",
  handler: () => ({ message: "Hello, World!" }),
})
export const getUser = defineHandler({
  route: "/users/:id",
  method: "GET",
  handler: ({ id, name }: { id: string; name?: string }) => ({ id, name }),
})
export const createUser = defineHandler({
  route: "/users",
  method: "POST",
  handler: ({ name, role }: { name?: string; role?: string }) => ({ ok: true, name, role }),
})
`,
  )
  await mkdir(join(hamurDir, "hello/server"), { recursive: true })
  await writeFile(
    join(hamurDir, "hello/hamur.config.ts"),
    `import { defineConfig } from "hamur"\nexport default defineConfig(() => ({ framework: "html" }))\n`,
  )
  await writeFile(join(hamurDir, "hello/server/index.ts"), `export { hello } from "./hello.ts"\n`)
  await writeFile(
    join(hamurDir, "hello/server/hello.ts"),
    `
import { defineHandler } from "hamur/server"
export const hello = defineHandler({ route: "/", method: "GET", raw: true, handler: () => "Hello, World!" })
`,
  )
  const hamurServer = join(hamurDir, "app/.output/server/index.mjs")
  const hamurBin = join(hamurDir, "app/.output-aot/app")
  const hamurHello = join(hamurDir, "hello/.output/server/index.mjs")
  const hamurAotFlags = [
    "--preset=bun-compile",
    "--set=build.bytecode=aot",
    "--set=outputDir=.output-aot",
  ]
  console.log("Building Hamur with `hamur build` (default and `bun-compile` AOT)...")
  for (const args of [["app"], ["app", ...hamurAotFlags], ["hello"]]) {
    const hamurBuild = Bun.spawn(["bun", "run", "hamur", "build", ...args], {
      cwd: hamurDir,
      stdout: "pipe",
      stderr: "pipe",
    })
    if ((await hamurBuild.exited) !== 0) {
      throw new Error(
        `hamur build ${args.join(" ")} failed:\n${await new Response(hamurBuild.stderr).text()}`,
      )
    }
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
    hyperDefaultBundleKb,
    elysiaV2BundleKb,
    elysiaBundleKb,
    honoBundleKb,
    h3BundleKb,
    hamurBundleKb,
    fastifyBundleKb,
    koaBundleKb,
    expressBundleKb,
    nestBundleKb,
  ] = await Promise.all([
    measureBundleKb("hyper-aot", hyperHello, "bun"),
    measureBundleKb("hyper-default", hyperDefaultHello, "bun"),
    measureBundleKb("elysia-v2", elysiaV2Hello, "bun"),
    measureBundleKb("elysia", elysiaHello, "bun"),
    measureBundleKb("hono", honoHello, "bun"),
    measureBundleKb("h3", h3Hello, "bun"),
    measureBundleKb("hamur", hamurHello, "bun"),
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
      name: "Hyper (minimal)",
      runtime: "Bun AOT",
      cmd: [hyperBin],
      bundleKb: hyperBundleKb,
    },
    {
      id: "hyper-default",
      name: "Hyper",
      runtime: "Bun AOT",
      cmd: [hyperDefaultBin],
      bundleKb: hyperDefaultBundleKb,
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
      id: "hamur",
      name: "Hamur",
      runtime: "Bun",
      cmd: ["bun", hamurServer],
      env: { HOST: "127.0.0.1" },
      readyMode: "http",
      bundleKb: hamurBundleKb,
    },
    {
      id: "hamur-aot",
      name: "Hamur",
      runtime: "Bun AOT",
      cmd: [hamurBin],
      env: { HOST: "127.0.0.1" },
      readyMode: "http",
      bundleKb: hamurBundleKb,
    },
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
  readonly paramsQueryRps: number
  readonly jsonPostRps: number
  readonly realWorldRps: number
  readonly memoryMb: number
  readonly bundleKb: number | null
}

async function main(): Promise<void> {
  const { bin: nodeBin, version: nodeVersion } = await resolveRealNode()

  console.log(
    `Framework Benchmark Suite — Bun ${Bun.version} vs Node ${nodeVersion} (${process.platform}/${process.arch}, ${CPU_CORES} cores)`,
  )
  console.log(
    `Config: ${SERVER_WORKERS} server workers | ${LOAD_WORKERS} load workers | ${TOTAL_CONNS} conns | PlainText p=16, JSON/Params/Post p=1 | ${DURATION_MS}ms/run | cooldown ${COOLDOWN_MS}ms (${SCENARIO_COOLDOWN_MS}ms/scenario)\n`,
  )

  const onlySet = process.env.TFB_ONLY
    ? new Set(process.env.TFB_ONLY.split(",").map((s) => s.trim()))
    : null
  if (!onlySet || ![...onlySet].every((id) => id === "hyper-aot" || id === "hyper-default")) {
    await ensureDeps()
  } else {
    await mkdir(APPS_DIR, { recursive: true })
    await mkdir(BINS_DIR, { recursive: true })
  }
  const allSpecs = await generateCompetitors(nodeBin, onlySet)
  const specs = onlySet ? allSpecs.filter((s) => onlySet.has(s.id)) : allSpecs
  const results: TfbResult[] = []

  // Let CPU thermals settle after AOT compilation / build steps before the first target.
  if (COOLDOWN_MS > 0) {
    process.stdout.write(`Cooling down CPU for ${COOLDOWN_MS}ms after compilation...\n`)
    await Bun.sleep(COOLDOWN_MS)
  }

  for (let specIdx = 0; specIdx < specs.length; specIdx++) {
    const spec = specs[specIdx]!
    if (specIdx > 0 && COOLDOWN_MS > 0) {
      await Bun.sleep(COOLDOWN_MS)
    }
    process.stdout.write(`Benchmarking ${spec.name} (${spec.runtime})... `)
    const { procs, ports } = await spawnWorkerPool(spec, SERVER_WORKERS)
    try {
      await verifyEndpoints(spec, ports[0]!)
      const plaintextTrials: number[] = []
      const jsonTrials: number[] = []
      const paramsTrials: number[] = []
      const postTrials: number[] = []
      for (let t = 0; t < TRIALS; t++) {
        plaintextTrials.push(await runDistributedLoad(ports, PLAINTEXT_REQ, 16))
        if (SCENARIO_COOLDOWN_MS > 0) await Bun.sleep(SCENARIO_COOLDOWN_MS)
        jsonTrials.push(await runDistributedLoad(ports, JSON_REQ, 1))
        if (SCENARIO_COOLDOWN_MS > 0) await Bun.sleep(SCENARIO_COOLDOWN_MS)
        paramsTrials.push(await runDistributedLoad(ports, PARAMS_QUERY_REQ, 1))
        if (SCENARIO_COOLDOWN_MS > 0) await Bun.sleep(SCENARIO_COOLDOWN_MS)
        postTrials.push(await runDistributedLoad(ports, JSON_POST_REQ, 1))
        if (t + 1 < TRIALS && SCENARIO_COOLDOWN_MS > 0) await Bun.sleep(SCENARIO_COOLDOWN_MS)
      }
      const plaintextRps = median(plaintextTrials)
      const jsonRps = median(jsonTrials)
      const paramsQueryRps = median(paramsTrials)
      const jsonPostRps = median(postTrials)
      const realWorldRps = Math.round((paramsQueryRps + jsonPostRps) / 2)
      const memoryMb = await measureRssMb(procs)
      results.push({
        id: spec.id,
        name: spec.name,
        runtime: spec.runtime,
        plaintextRps,
        jsonRps,
        paramsQueryRps,
        jsonPostRps,
        realWorldRps,
        memoryMb,
        bundleKb: spec.bundleKb,
      })
      console.log(
        `Plain: ${plaintextRps.toLocaleString()} | JSON: ${jsonRps.toLocaleString()} | Real: ${realWorldRps.toLocaleString()} req/s | RSS: ${memoryMb} MB | Bundle: ${spec.bundleKb !== null ? `${spec.bundleKb} KB` : "n/a"}`,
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

  const byReal = [...results].sort((a, b) => b.realWorldRps - a.realWorldRps)
  console.log(
    `\n=== Params + POST avg (avg GET /users/:id?name & POST /users JSON, c=${TOTAL_CONNS}, p=1) ===`,
  )
  for (const r of byReal) {
    const barLen = Math.max(1, Math.round((r.realWorldRps / byReal[0]!.realWorldRps) * 40))
    console.log(
      `${`${r.name} (${r.runtime})`.padEnd(22)} ${"█".repeat(barLen).padEnd(40)} ${r.realWorldRps.toLocaleString().padStart(12)} reqs/s`,
    )
  }

  const byMem = [...results].sort((a, b) => a.memoryMb - b.memoryMb)
  console.log(`\n=== Memory RSS after load (lower is better) ===`)
  for (const r of byMem) {
    console.log(`${`${r.name} (${r.runtime})`.padEnd(22)} ${`${r.memoryMb} MB`.padStart(10)}`)
  }

  const byBundle = results
    .filter((r) => r.bundleKb !== null)
    .sort((a, b) => a.bundleKb! - b.bundleKb!)
  console.log(`\n=== Minified Hello World JS Bundle (lower is better) ===`)
  for (const r of byBundle) {
    console.log(`${`${r.name} (${r.runtime})`.padEnd(22)} ${`${r.bundleKb} KB`.padStart(10)}`)
  }

  if (hyper && express && fastify) {
    console.log(
      `\nMultipliers (PlainText): ${(hyper.plaintextRps / express.plaintextRps).toFixed(1)}x faster than Express | ${(hyper.plaintextRps / fastify.plaintextRps).toFixed(1)}x faster than Fastify`,
    )
    console.log(
      `Multipliers (JSON):      ${(hyper.jsonRps / express.jsonRps).toFixed(1)}x faster than Express | ${(hyper.jsonRps / fastify.jsonRps).toFixed(1)}x faster than Fastify`,
    )
    console.log(
      `Multipliers (Params + POST avg): ${(hyper.realWorldRps / express.realWorldRps).toFixed(1)}x faster than Express | ${(hyper.realWorldRps / fastify.realWorldRps).toFixed(1)}x faster than Fastify`,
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
