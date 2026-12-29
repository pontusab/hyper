#!/usr/bin/env bun
/**
 * Per-package bundle delta & hot-path overhead benchmarker.
 *
 * Produces `apps/website/lib/package-perf.json`, consumed by:
 *   - `tools/registry/build.ts`      -> `/r/index.json`, `/r/<name>.json`, `/mcp`, CLI snapshot
 *   - `apps/website/lib/package-perf.ts` -> Package doc page impact icon + popover
 *
 * Usage:
 *   bun run bench:packages               # full run (bundle + hot-path latency)
 *   bun run bench:packages --bundle-only # deterministic bundle sizes only (preserves runtime stats)
 */

import { createHmac } from "node:crypto"
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { cpus, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Hyper, ok } from "../packages/core/src/index.ts"
import type { PackagePerf, PackagePerfScope, PackagePerfTier } from "./registry-types.ts"

const ROOT = resolve(import.meta.dir, "..")
const PACKAGES_DIR = join(ROOT, "packages")
const OUT_FILE = resolve(ROOT, "apps/website/lib/package-perf.json")

const BUNDLE_ONLY = process.argv.includes("--bundle-only")
const ITERATIONS = Number(process.env.PKG_BENCH_ITERS ?? 50_000)
const WARMUP = Number(process.env.PKG_BENCH_WARMUP ?? 5_000)
const ROUNDS = Number(process.env.PKG_BENCH_ROUNDS ?? 7)

interface PackageMeta {
  readonly scope: PackagePerfScope
  /** Explicit tier for non-benchmarked packages; hot-path packages derive tier from overheadUs. */
  readonly tier?: PackagePerfTier
  readonly tags: readonly string[]
  readonly standalone?: boolean
}

const PACKAGE_META: Readonly<Record<string, PackageMeta>> = {
  // Core
  core: {
    scope: "hot-path",
    tier: "sub-us",
    standalone: true,
    tags: ["0 deps", "Bun.serve", "AOT"],
  },

  // Hot-path middleware (benchmarked against bare @hyper/core)
  "api-key": { scope: "hot-path", tags: ["0 deps", "timingSafeEqual", "SHA-256"] },
  "auth-jwt": { scope: "hot-path", tags: ["0 deps", "HMAC/JWKS", "AOT"] },
  "basic-auth": { scope: "hot-path", tags: ["0 deps", "timingSafeEqual", "SHA-256"] },
  cache: { scope: "hot-path", tags: ["0 deps", "LRU + SWR", "xxHash3"] },
  "circuit-breaker": { scope: "hot-path", tags: ["0 deps", "O(1) state", "AOT"] },
  compress: { scope: "hot-path", tags: ["0 deps", "Bun.zstd/gzip", "streaming"] },
  "context-storage": { scope: "hot-path", tags: ["0 deps", "AsyncLocalStorage", "UUIDv7"] },
  cors: { scope: "hot-path", tags: ["0 deps", "pre-compiled", "AOT"] },
  csp: { scope: "hot-path", tags: ["0 deps", "pre-baked headers", "AOT"] },
  etag: { scope: "hot-path", tags: ["0 deps", "Bun.hash.xxHash3", "304"] },
  idempotency: { scope: "hot-path", tags: ["0 deps", "caller-scoped", "AOT"] },
  "ip-filter": { scope: "hot-path", tags: ["0 deps", "pre-compiled CIDR", "AOT"] },
  log: { scope: "hot-path", tags: ["0 deps", "wide-event", "auto-redact"] },
  msgpack: { scope: "hot-path", tags: ["0 deps", "binary codec", "AOT"] },
  otel: { scope: "hot-path", tags: ["0 deps", "W3C traceparent", "OTLP"] },
  "rate-limit": { scope: "hot-path", tags: ["0 deps", "bounded LRU", "IPv6 /64"] },
  session: { scope: "hot-path", tags: ["0 deps", "HMAC cookie", "CSRF-bound"] },
  timing: { scope: "hot-path", tags: ["0 deps", "Bun.nanoseconds", "Server-Timing"] },

  // Zero hot-path overhead (boot-time, build-time, dev-only, or client-only)
  "agent-rules": {
    scope: "dev",
    tier: "zero",
    standalone: true,
    tags: ["0 B runtime", "AGENTS.md"],
  },
  cli: { scope: "dev", tier: "zero", standalone: true, tags: ["dev/build CLI", "0 server cost"] },
  client: {
    scope: "dev",
    tier: "zero",
    standalone: true,
    tags: ["0 deps", "client SDK", "typed RPC"],
  },
  react: {
    scope: "route",
    tier: "route",
    tags: ["peer: react", "SSR stream", "React Email"],
  },
  "tanstack-query": {
    scope: "dev",
    tier: "zero",
    standalone: true,
    tags: ["peer: @tanstack/query-core", "DataTag", "client SDK"],
  },
  "create-hyper": {
    scope: "dev",
    tier: "zero",
    standalone: true,
    tags: ["scaffolder", "0 server cost"],
  },
  cron: { scope: "boot", tier: "zero", tags: ["0 deps", "bitmask match", "background"] },
  "dev-mcp": { scope: "dev", tier: "zero", tags: ["dev only", "local MCP"] },
  env: { scope: "boot", tier: "zero", tags: ["0 deps", "boot-time only", "secret redact"] },
  "llms-txt": { scope: "boot", tier: "zero", tags: ["0 deps", "pre-rendered", "0 µs/req"] },
  openapi: { scope: "boot", tier: "zero", tags: ["0 deps", "boot-compiled", "OpenAPI 3.1"] },
  "openapi-arktype": { scope: "boot", tier: "zero", tags: ["boot-time", "ArkType"] },
  "openapi-valibot": { scope: "boot", tier: "zero", tags: ["boot-time", "Valibot"] },
  "openapi-zod": { scope: "boot", tier: "zero", tags: ["boot-time", "Zod"] },
  testing: { scope: "dev", tier: "zero", tags: ["0 deps", "in-process", "test only"] },

  // Route-scoped handlers & adapters (zero overhead on unrelated routes)
  auth: { scope: "route", tier: "route", tags: ["0 deps", "route-scoped", "ctx.auth"] },
  billing: { scope: "route", tier: "route", tags: ["0 deps", "checkout/portal", "route-scoped"] },
  connect: {
    scope: "route",
    tier: "route",
    tags: ["peer: @connectrpc/connect", "Connect + gRPC-Web", "route-scoped"],
  },
  effect: { scope: "route", tier: "route", tags: ["peer: effect", "route-scoped", "Layers"] },
  health: { scope: "route", tier: "route", tags: ["0 deps", "probe routes", "drain mode"] },
  mcp: { scope: "route", tier: "route", tags: ["route-scoped", "JSON-RPC 2.0", "AOT"] },
  oauth: { scope: "route", tier: "route", tags: ["0 deps", "PKCE S256", "JWKS"] },
  static: { scope: "route", tier: "route", tags: ["0 deps", "Bun.file()", "Range + 304"] },
  subscribe: { scope: "route", tier: "route", tags: ["0 deps", "SSE stream", "route-scoped"] },
  trpc: { scope: "route", tier: "route", tags: ["route-scoped", "tRPC adapter"] },
  webhook: { scope: "route", tier: "route", tags: ["0 deps", "HMAC-SHA256", "route-scoped"] },

  // External SDK / network I/O integrations
  arcjet: { scope: "io", tier: "io", tags: ["peer: @arcjet/bun", "network I/O", "clientIp()"] },
  "better-auth": { scope: "io", tier: "io", tags: ["peer: better-auth", "auth routes", "I/O"] },
  clerk: { scope: "io", tier: "io", tags: ["peer: @clerk/backend", "JWKS verify", "I/O"] },
  evlog: { scope: "io", tier: "io", tags: ["peer: evlog", "wide-event", "ALS"] },
  flags: { scope: "io", tier: "io", tags: ["OpenFeature", "provider I/O"] },
  inngest: { scope: "io", tier: "io", tags: ["peer: inngest", "webhook route", "I/O"] },
  polar: { scope: "io", tier: "io", tags: ["peer: @polar-sh/sdk", "billing routes", "I/O"] },
  posthog: { scope: "io", tier: "io", tags: ["peer: posthog-node", "async flush", "I/O"] },
  proxy: { scope: "io", tier: "io", tags: ["0 deps", "zero-copy stream", "upstream I/O"] },
  sentry: { scope: "io", tier: "io", tags: ["peer: @sentry/bun", "error hook", "I/O"] },
  stripe: { scope: "io", tier: "io", tags: ["peer: stripe", "billing routes", "I/O"] },
  supabase: { scope: "io", tier: "io", tags: ["0 deps", "JWKS/HMAC", "webhook"] },
  neon: { scope: "io", tier: "io", tags: ["0 deps", "EdDSA JWKS", "ctx.auth"] },
  upstash: { scope: "io", tier: "io", tags: ["QStash/Redis", "network I/O"] },
  workos: { scope: "io", tier: "io", tags: ["peer: @workos-inc/node", "JWKS verify", "I/O"] },
}

interface PackageJson {
  readonly name: string
  readonly peerDependencies?: Record<string, string>
  readonly peerDependenciesMeta?: Record<string, { optional?: boolean }>
  readonly dependencies?: Record<string, string>
}

interface PerfSnapshot {
  readonly date: string
  readonly bunVersion: string
  readonly platform: string
  readonly cpuModel: string
  readonly iterations: number
  readonly rounds: number
  readonly coreBaseline: {
    readonly p50Us: number
    readonly rps: number
    readonly minKb: number
    readonly gzipKb: number
  }
  readonly packages: Record<string, PackagePerf>
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

async function measureBundle(name: string, meta: PackageMeta): Promise<PackagePerf["bundle"]> {
  if (name === "agent-rules") {
    return { minKb: 0, gzipKb: 0, externalDeps: 0 }
  }

  const pkgDir = join(PACKAGES_DIR, name)
  const pkgJsonPath = join(pkgDir, "package.json")
  const pkg = JSON.parse(await readFile(pkgJsonPath, "utf8")) as PackageJson

  const requiredPeerSdks: string[] = []
  const allExternalPeers: string[] = []

  for (const [dep] of Object.entries(pkg.peerDependencies ?? {})) {
    if (dep.startsWith("@hyper/")) continue
    allExternalPeers.push(dep)
    if (!pkg.peerDependenciesMeta?.[dep]?.optional) {
      requiredPeerSdks.push(dep)
    }
  }
  for (const [dep] of Object.entries(pkg.dependencies ?? {})) {
    if (dep.startsWith("@hyper/")) continue
    allExternalPeers.push(dep)
    if (!requiredPeerSdks.includes(dep)) {
      requiredPeerSdks.push(dep)
    }
  }
  requiredPeerSdks.sort()

  const entry = join(pkgDir, "src/index.ts")
  if (!(await exists(entry))) {
    return {
      minKb: 0,
      gzipKb: 0,
      externalDeps: requiredPeerSdks.length,
      ...(requiredPeerSdks.length > 0 && { peerSdks: requiredPeerSdks }),
    }
  }

  const scratch = join(tmpdir(), `hyper-pkg-bundle-${name}-${process.pid}`)
  await mkdir(scratch, { recursive: true })
  const wrapper = join(scratch, "entry.ts")
  await writeFile(wrapper, `export * from ${JSON.stringify(entry)}\n`)

  const external = [...allExternalPeers, ...(meta.standalone ? [] : ["@hyper/core"])]

  try {
    const result = await Bun.build({
      entrypoints: [wrapper],
      target: "bun",
      minify: true,
      external,
    })
    if (!result.success) {
      const msg = result.logs.map((l) => l.message).join("; ")
      throw new Error(`Bun.build failed for ${name}: ${msg}`)
    }
    const bytes = new Uint8Array(await result.outputs[0]!.arrayBuffer())
    const gz = Bun.gzipSync(bytes, { level: 9 })
    return {
      minKb: round1(bytes.byteLength / 1024),
      gzipKb: round1(gz.byteLength / 1024),
      externalDeps: requiredPeerSdks.length,
      ...(requiredPeerSdks.length > 0 && { peerSdks: requiredPeerSdks }),
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

interface HotPathCase {
  readonly name: string
  readonly build: () => Promise<{
    readonly app: Hyper
    readonly makeReq: () => Request
    readonly verify?: (res: Response) => void
  }>
}

function makeHs256Jwt(secret: string): string {
  const b64u = (v: string | Buffer) =>
    Buffer.from(v).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  const header = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }))
  const payload = b64u(
    JSON.stringify({
      sub: "user_1",
      scope: "read",
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
  )
  const sig = b64u(createHmac("sha256", secret).update(`${header}.${payload}`).digest())
  return `${header}.${payload}.${sig}`
}

async function buildHotPathCases(): Promise<readonly HotPathCase[]> {
  const SECRET = "hyper-benchmark-secret-key-at-least-32-bytes-long!"
  const LARGE_PAYLOAD = {
    items: Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item-${i}`, ok: true })),
  }

  return [
    {
      name: "api-key",
      build: async () => {
        const { apiKey } = await import("../packages/api-key/src/index.ts")
        const app = new Hyper()
          .use(apiKey({ keys: ["sk_live_benchmark_key_1234567890"] }))
          .get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () =>
            new Request("http://localhost/ping", {
              headers: { "x-api-key": "sk_live_benchmark_key_1234567890" },
            }),
        }
      },
    },
    {
      name: "auth-jwt",
      build: async () => {
        const { authJwt } = await import("../packages/auth-jwt/src/index.ts")
        const token = makeHs256Jwt(SECRET)
        const app = new Hyper()
          .use(authJwt({ secret: SECRET }))
          .get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () =>
            new Request("http://localhost/ping", {
              headers: { authorization: `Bearer ${token}` },
            }),
        }
      },
    },
    {
      name: "basic-auth",
      build: async () => {
        const { basicAuth } = await import("../packages/basic-auth/src/index.ts")
        const cred = Buffer.from("admin:s3cr3t-pass").toString("base64")
        const app = new Hyper()
          .use(basicAuth({ username: "admin", password: "s3cr3t-pass" }))
          .get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () =>
            new Request("http://localhost/ping", {
              headers: { authorization: `Basic ${cred}` },
            }),
        }
      },
    },
    {
      name: "cache",
      build: async () => {
        const { cache, memoryCache } = await import("../packages/cache/src/index.ts")
        const app = new Hyper()
          .use(cache({ store: memoryCache(), maxAge: 60 }))
          .get("/ping", () => ok({ ok: true }))
        // Prime cache so benchmark measures cached hit path
        await app.fetch(new Request("http://localhost/ping"))
        return {
          app,
          makeReq: () => new Request("http://localhost/ping"),
        }
      },
    },
    {
      name: "circuit-breaker",
      build: async () => {
        const { circuitBreaker } = await import("../packages/circuit-breaker/src/index.ts")
        const app = new Hyper()
          .use(circuitBreaker({ failureThreshold: 5, resetTimeoutMs: 30_000 }))
          .get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () => new Request("http://localhost/ping"),
        }
      },
    },
    {
      name: "compress",
      build: async () => {
        const { compress } = await import("../packages/compress/src/index.ts")
        const app = new Hyper()
          .use(compress({ threshold: 256 }))
          .get("/ping", () => ok(LARGE_PAYLOAD))
        return {
          app,
          makeReq: () =>
            new Request("http://localhost/ping", {
              headers: { "accept-encoding": "zstd" },
            }),
          verify: (res) => {
            if (res.headers.get("content-encoding") !== "zstd") {
              throw new Error("compress middleware did not set content-encoding: zstd")
            }
          },
        }
      },
    },
    {
      name: "context-storage",
      build: async () => {
        const { contextStorage } = await import("../packages/context-storage/src/index.ts")
        const app = new Hyper().use(contextStorage()).get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () => new Request("http://localhost/ping"),
        }
      },
    },
    {
      name: "cors",
      build: async () => {
        const { cors } = await import("../packages/cors/src/index.ts")
        const app = new Hyper()
          .plugin(cors({ origin: ["https://app.example.com"] }))
          .get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () =>
            new Request("http://localhost/ping", {
              headers: { origin: "https://app.example.com" },
            }),
          verify: (res) => {
            if (res.headers.get("access-control-allow-origin") !== "https://app.example.com") {
              throw new Error("cors plugin did not attach ACAO header")
            }
          },
        }
      },
    },
    {
      name: "csp",
      build: async () => {
        const { csp } = await import("../packages/csp/src/index.ts")
        const app = new Hyper().plugin(csp()).get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () => new Request("http://localhost/ping"),
          verify: (res) => {
            if (!res.headers.get("content-security-policy")) {
              throw new Error("csp plugin did not attach CSP header")
            }
          },
        }
      },
    },
    {
      name: "etag",
      build: async () => {
        const { etag } = await import("../packages/etag/src/index.ts")
        const app = new Hyper().use(etag()).get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () => new Request("http://localhost/ping"),
          verify: (res) => {
            if (!res.headers.get("etag")) {
              throw new Error("etag middleware did not attach ETag header")
            }
          },
        }
      },
    },
    {
      name: "idempotency",
      build: async () => {
        const { idempotency, memoryStore } = await import("../packages/idempotency/src/index.ts")
        const app = new Hyper()
          .use(idempotency({ store: memoryStore() }))
          .post("/ping", () => ok({ ok: true }))
        // Prime one key so benchmark measures steady-state replay hit
        await app.fetch(
          new Request("http://localhost/ping", {
            method: "POST",
            headers: { "idempotency-key": "bench-key-1", authorization: "Bearer bench-token" },
          }),
        )
        return {
          app,
          makeReq: () =>
            new Request("http://localhost/ping", {
              method: "POST",
              headers: { "idempotency-key": "bench-key-1", authorization: "Bearer bench-token" },
            }),
          verify: (res) => {
            if (res.headers.get("idempotent-replayed") !== "true") {
              throw new Error("idempotency middleware did not replay cached response")
            }
          },
        }
      },
    },
    {
      name: "ip-filter",
      build: async () => {
        const { ipFilter } = await import("../packages/ip-filter/src/index.ts")
        let ip = "203.0.113.42"
        const app = new Hyper()
          .use(
            ipFilter({
              deny: ["198.51.100.0/24", "2001:db8::/32"],
              getIp: () => ip,
            }),
          )
          .get("/ping", () => ok({ ok: true }))
        // Sanity check that the CIDR matcher actually blocks denied IPs
        ip = "198.51.100.9"
        const blocked = await app.fetch(new Request("http://localhost/ping"))
        if (blocked.status !== 403) throw new Error("ip-filter did not block denied CIDR")
        ip = "203.0.113.42"
        return {
          app,
          makeReq: () => new Request("http://localhost/ping"),
        }
      },
    },
    {
      name: "log",
      build: async () => {
        const { log } = await import("../packages/log/src/index.ts")
        let count = 0
        const app = new Hyper()
          .plugin(
            log({
              drains: [
                {
                  write() {
                    count++
                  },
                },
              ],
            }),
          )
          .get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () => new Request("http://localhost/ping"),
          verify: () => {
            if (count === 0) throw new Error("log plugin drain was never invoked")
          },
        }
      },
    },
    {
      name: "msgpack",
      build: async () => {
        const { msgpack } = await import("../packages/msgpack/src/index.ts")
        const app = new Hyper().use(msgpack()).get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () =>
            new Request("http://localhost/ping", {
              headers: { accept: "application/msgpack" },
            }),
          verify: (res) => {
            if (!res.headers.get("content-type")?.includes("msgpack")) {
              throw new Error("msgpack middleware did not encode response")
            }
          },
        }
      },
    },
    {
      name: "otel",
      build: async () => {
        const { SloRecorder, otel } = await import("../packages/otel/src/index.ts")
        const recorder = new SloRecorder()
        const app = new Hyper().use(otel({ recorder })).get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () => new Request("http://localhost/ping"),
        }
      },
    },
    {
      name: "rate-limit",
      build: async () => {
        const { memoryLimiter, rateLimit } = await import("../packages/rate-limit/src/index.ts")
        const app = new Hyper()
          .use(
            rateLimit({
              store: memoryLimiter(),
              limit: 10_000_000,
              window: 60_000,
              key: () => "bench-client",
            }),
          )
          .get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () => new Request("http://localhost/ping"),
          verify: (res) => {
            if (!res.headers.get("ratelimit-remaining")) {
              throw new Error("rate-limit middleware did not attach rate limit headers")
            }
          },
        }
      },
    },
    {
      name: "session",
      build: async () => {
        const { memorySessions, session } = await import("../packages/session/src/index.ts")
        const app = new Hyper()
          .use(session({ secret: SECRET, store: memorySessions(), cookie: { secure: false } }))
          .get("/login", ({ ctx }) => {
            ctx.session?.set("userId", "u1")
            return ok({ ok: true })
          })
          .get("/ping", () => ok({ ok: true }))
        const loginRes = await app.fetch(new Request("http://localhost/login"))
        const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
        return {
          app,
          makeReq: () =>
            new Request("http://localhost/ping", {
              headers: cookie ? { cookie } : {},
            }),
        }
      },
    },
    {
      name: "timing",
      build: async () => {
        const { timing } = await import("../packages/timing/src/index.ts")
        const app = new Hyper().use(timing()).get("/ping", () => ok({ ok: true }))
        return {
          app,
          makeReq: () => new Request("http://localhost/ping"),
          verify: (res) => {
            if (!res.headers.get("server-timing")) {
              throw new Error("timing middleware did not attach Server-Timing header")
            }
          },
        }
      },
    },
  ]
}

async function runSingleBench(
  app: Hyper,
  makeReq: () => Request,
  iters: number,
  warmup: number,
): Promise<{ readonly avgUs: number; readonly rps: number }> {
  for (let i = 0; i < warmup; i++) {
    const res = await app.fetch(makeReq())
    if (res.status >= 400) {
      throw new Error(`benchmark request returned status ${res.status}`)
    }
  }
  const t0 = Bun.nanoseconds()
  for (let i = 0; i < iters; i++) {
    await app.fetch(makeReq())
  }
  const elapsedNs = Bun.nanoseconds() - t0
  const avgUs = elapsedNs / iters / 1000
  const rps = Math.round((iters / elapsedNs) * 1e9)
  return { avgUs, rps }
}

async function measureHotPath(c: HotPathCase): Promise<{
  readonly overheadUs: number
  readonly rpsDeltaPct: number
  readonly baseUs: number
  readonly baseRps: number
}> {
  const { app, makeReq, verify } = await c.build()
  const preflight = await app.fetch(makeReq())
  if (preflight.status >= 400) {
    throw new Error(`${c.name}: preflight returned status ${preflight.status}`)
  }
  verify?.(preflight)
  const isPost = makeReq().method === "POST"
  const isLarge = c.name === "compress"
  const largePayload = {
    items: Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item-${i}`, ok: true })),
  }
  const baseApp = isPost
    ? new Hyper().post("/ping", () => ok({ ok: true }))
    : new Hyper().get("/ping", () => ok(isLarge ? largePayload : { ok: true }))
  const makeBaseReq = () =>
    new Request("http://localhost/ping", { method: isPost ? "POST" : "GET" })

  const deltas: number[] = []
  const pcts: number[] = []
  const baseUsList: number[] = []
  const baseRpsList: number[] = []

  // Interleave baseline & target rounds to cancel thermal/GC drift
  for (let r = 0; r < ROUNDS; r++) {
    const base = await runSingleBench(baseApp, makeBaseReq, ITERATIONS, WARMUP)
    const target = await runSingleBench(app, makeReq, ITERATIONS, WARMUP)
    const delta = Math.max(0, target.avgUs - base.avgUs)
    const pct = base.rps > 0 ? Math.min(0, ((target.rps - base.rps) / base.rps) * 100) : 0
    deltas.push(delta)
    pcts.push(pct)
    baseUsList.push(base.avgUs)
    baseRpsList.push(base.rps)
  }

  return {
    overheadUs: round2(median(deltas)),
    rpsDeltaPct: round1(median(pcts)),
    baseUs: round2(median(baseUsList)),
    baseRps: Math.round(median(baseRpsList)),
  }
}

async function discoverPackageNames(): Promise<string[]> {
  const dirs = await readdir(PACKAGES_DIR, { withFileTypes: true })
  const names = new Set<string>(["agent-rules"])
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    if (await exists(join(PACKAGES_DIR, d.name, "package.json"))) {
      names.add(d.name)
    }
  }
  return [...names].sort()
}

async function main(): Promise<void> {
  const names = await discoverPackageNames()
  const missingMeta = names.filter((n) => !PACKAGE_META[n])
  if (missingMeta.length > 0) {
    throw new Error(`Missing PACKAGE_META entries for: ${missingMeta.join(", ")}`)
  }

  let existing: PerfSnapshot | null = null
  if (BUNDLE_ONLY && (await exists(OUT_FILE))) {
    existing = JSON.parse(await readFile(OUT_FILE, "utf8")) as PerfSnapshot
  }

  // 1. Measure bundle sizes for all packages
  const bundles = new Map<string, PackagePerf["bundle"]>()
  console.log(`Measuring bundle sizes for ${names.length} packages...`)
  for (const name of names) {
    const meta = PACKAGE_META[name]!
    const bundle = await measureBundle(name, meta)
    bundles.set(name, bundle)
  }

  // 2. Measure core baseline + hot-path middleware
  let coreBaseline = existing?.coreBaseline ?? {
    p50Us: 0,
    rps: 0,
    minKb: bundles.get("core")!.minKb,
    gzipKb: bundles.get("core")!.gzipKb,
  }
  coreBaseline = {
    ...coreBaseline,
    minKb: bundles.get("core")!.minKb,
    gzipKb: bundles.get("core")!.gzipKb,
  }

  const runtimeByPkg = new Map<string, PackagePerf["runtime"]>()

  if (BUNDLE_ONLY && existing) {
    for (const [k, v] of Object.entries(existing.packages)) {
      runtimeByPkg.set(k, v.runtime)
    }
    console.log("(--bundle-only) Preserving existing runtime latency measurements.")
  } else {
    console.log(`Measuring bare @hyper/core baseline (${ROUNDS}x ${ITERATIONS} reqs)...`)
    const bareApp = new Hyper().get("/ping", () => ok({ ok: true }))
    const baseRuns: { avgUs: number; rps: number }[] = []
    for (let r = 0; r < ROUNDS; r++) {
      baseRuns.push(
        await runSingleBench(
          bareApp,
          () => new Request("http://localhost/ping"),
          ITERATIONS,
          WARMUP,
        ),
      )
    }
    coreBaseline = {
      p50Us: round2(median(baseRuns.map((x) => x.avgUs))),
      rps: Math.round(median(baseRuns.map((x) => x.rps))),
      minKb: bundles.get("core")!.minKb,
      gzipKb: bundles.get("core")!.gzipKb,
    }
    console.log(
      `  core baseline: ${coreBaseline.p50Us} µs/req (${coreBaseline.rps.toLocaleString()} req/s) · ${coreBaseline.minKb} KB min (${coreBaseline.gzipKb} KB gz)`,
    )

    const cases = await buildHotPathCases()
    console.log(`Benchmarking ${cases.length} hot-path middleware packages...`)
    for (const c of cases) {
      const res = await measureHotPath(c)
      runtimeByPkg.set(c.name, {
        overheadUs: res.overheadUs,
        rpsDeltaPct: res.rpsDeltaPct,
      })
      const b = bundles.get(c.name)!
      console.log(
        `  ${c.name.padEnd(18)} +${String(res.overheadUs).padStart(5)} µs/req (${String(res.rpsDeltaPct).padStart(5)}%)   +${String(b.minKb).padStart(4)} KB min (${b.gzipKb} KB gz)`,
      )
    }
  }

  // 3. Assemble final snapshot
  const packages: Record<string, PackagePerf> = {}
  for (const name of names) {
    const meta = PACKAGE_META[name]!
    const bundle = bundles.get(name)!
    let runtime: PackagePerf["runtime"]
    let tier: PackagePerfTier

    if (name === "core") {
      runtime = { overheadUs: coreBaseline.p50Us, rpsDeltaPct: 0 }
      tier = "sub-us"
    } else if (meta.scope === "hot-path") {
      runtime = runtimeByPkg.get(name) ?? { overheadUs: null, rpsDeltaPct: null }
      tier = runtime.overheadUs !== null && runtime.overheadUs < 1.0 ? "sub-us" : "us"
    } else if (meta.tier === "zero") {
      runtime = { overheadUs: 0, rpsDeltaPct: 0 }
      tier = "zero"
    } else {
      runtime = { overheadUs: null, rpsDeltaPct: null }
      tier = meta.tier ?? (meta.scope === "io" ? "io" : "route")
    }

    packages[name] = {
      tier,
      scope: meta.scope,
      ...(meta.standalone && { standalone: true }),
      bundle,
      runtime,
      tags: meta.tags,
    }
  }

  const snapshot: PerfSnapshot = {
    date: new Date().toISOString().slice(0, 10),
    bunVersion: Bun.version,
    platform: `${process.platform}/${process.arch}`,
    cpuModel: cpus()[0]?.model?.trim() || "unknown",
    iterations: ITERATIONS,
    rounds: ROUNDS,
    coreBaseline,
    packages,
  }

  await writeFile(OUT_FILE, `${JSON.stringify(snapshot, null, 2)}\n`)
  console.log(`\nWrote ${OUT_FILE} (${names.length} packages).`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
