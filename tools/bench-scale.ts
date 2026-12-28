/**
 * Reproducible scale, real-app, and typecheck benchmark suite for Hyper.
 *
 * Measures:
 *   1. Startup time & RSS at 25 vs 400 routes (distinct 5-field schemas per route)
 *      across No validator, Valibot, and Zod v4.
 *   2. Real-app workload: authenticated (`@hyper/auth-jwt` HS256 Bearer verify) +
 *      validated (`POST /api/orders/:orgId` query + 5-field JSON body) +
 *      structured JSON logging (silent sink), with proper HTTP/1.1 framing.
 *   3. 400-route typed `Hyper` + `createRpcClient<typeof app>()` typecheck speed
 *      (`bun check` and `tsc --noEmit`).
 *
 * Writes results with git SHA & package versions to:
 *   `apps/website/lib/scale-benchmark-data.json`
 *
 * Run: `bun run bench:scale`
 */

import { createHmac } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { cpus, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const ROOT = resolve(import.meta.dir, "..")
const OUT_PATH = join(ROOT, "apps/website/lib/scale-benchmark-data.json")
const CORE_ENTRY = join(ROOT, "packages/core/src/index.ts")
const CLIENT_ENTRY = join(ROOT, "packages/client/src/index.ts")
const AUTH_JWT_ENTRY = join(ROOT, "packages/auth-jwt/src/index.ts")
const VALIBOT_ENTRY = Bun.resolveSync("valibot", join(ROOT, "packages/openapi-valibot"))
const ZOD_ENTRY = Bun.resolveSync("zod", join(ROOT, "packages/openapi-zod"))
const VALIBOT_PKG_DIR = findPackageRoot(VALIBOT_ENTRY)
const ZOD_PKG_DIR = findPackageRoot(ZOD_ENTRY)

const JWT_SECRET = "hyper-scale-bench-secret-32-bytes-ok!"
const STARTUP_TRIALS = 3
const WORKLOAD_TRIALS = 3
const WORKLOAD_CONNECTIONS = 32
const WORKLOAD_WARMUP_MS = 500
const WORKLOAD_DURATION_MS = 2500
const TYPECHECK_TRIALS = 3

function findPackageRoot(entry: string): string {
  let dir = dirname(entry)
  while (dir !== dirname(dir)) {
    try {
      readFileSync(join(dir, "package.json"), "utf8")
      return dir
    } catch {
      dir = dirname(dir)
    }
  }
  return dirname(entry)
}

function readPkgVersion(pkgDir: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
      version?: string
    }
    return pkg.version ?? "unknown"
  } catch {
    return "unknown"
  }
}

function getGitSha(): string {
  const proc = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: ROOT, stdout: "pipe" })
  return proc.stdout.toString().trim() || "unknown"
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function signHs256Jwt(payload: Record<string, unknown>, secret: string): string {
  const b64url = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url")
  const header = b64url({ alg: "HS256", typ: "JWT" })
  const body = b64url(payload)
  const sig = createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url")
  return `${header}.${body}.${sig}`
}

async function sampleRssMb(pid: number): Promise<number> {
  const proc = Bun.spawn(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe" })
  const txt = (await new Response(proc.stdout).text()).trim()
  await proc.exited
  const kb = Number.parseInt(txt, 10)
  return Number.isFinite(kb) ? round1(kb / 1024) : 0
}

type ValidatorKind = "none" | "valibot" | "zod"

function buildStartupScript(validator: ValidatorKind, routeCount: number): string {
  const imports = [
    `import { Hyper } from ${JSON.stringify(CORE_ENTRY)}`,
    validator === "valibot" ? `import * as v from ${JSON.stringify(VALIBOT_ENTRY)}` : "",
    validator === "zod" ? `import { z } from ${JSON.stringify(ZOD_ENTRY)}` : "",
  ]
    .filter(Boolean)
    .join("\n")

  const lines: string[] = [`const t0 = performance.now()`, imports, `let app = new Hyper()`]

  for (let i = 0; i < routeCount; i++) {
    if (validator === "none") {
      lines.push(
        `app = app.post("/r/${i}/:id", ({ params, body }) => ({ id: params.id, ok: true, idx: ${i}, hasBody: body !== undefined }))`,
      )
    } else if (validator === "valibot") {
      lines.push(
        `app = app.post("/r/${i}/:id", {`,
        `  query: v.object({ cursor: v.optional(v.string()), limit: v.optional(v.string()) }),`,
        `  body: v.object({`,
        `    name_${i}: v.pipe(v.string(), v.minLength(1)),`,
        `    email_${i}: v.pipe(v.string(), v.email()),`,
        `    qty_${i}: v.pipe(v.number(), v.minValue(1)),`,
        `    active_${i}: v.boolean(),`,
        `    tag_${i}: v.optional(v.string()),`,
        `  }),`,
        `}, ({ params, body }) => ({ id: params.id, name: body.name_${i}, qty: body.qty_${i} }))`,
      )
    } else {
      lines.push(
        `app = app.post("/r/${i}/:id", {`,
        `  query: z.object({ cursor: z.string().optional(), limit: z.string().optional() }),`,
        `  body: z.object({`,
        `    name_${i}: z.string().min(1),`,
        `    email_${i}: z.email(),`,
        `    qty_${i}: z.number().min(1),`,
        `    active_${i}: z.boolean(),`,
        `    tag_${i}: z.string().optional(),`,
        `  }),`,
        `}, ({ params, body }) => ({ id: params.id, name: body.name_${i}, qty: body.qty_${i} }))`,
      )
    }
  }

  lines.push(
    `app = app.get("/health", () => ({ ok: true }))`,
    `app.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })`,
    `const startupMs = performance.now() - t0`,
    `console.log(\`READY \${app.server!.port} \${startupMs.toFixed(2)}\`)`,
  )

  return lines.join("\n")
}

async function waitForReady(
  proc: Bun.Subprocess<"ignore", "pipe", "pipe">,
): Promise<{ readonly port: number; readonly startupMs: number }> {
  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        const err = await new Response(proc.stderr).text()
        throw new Error(`server exited before READY: ${err}`)
      }
      buf += decoder.decode(value, { stream: true })
      const nl = buf.indexOf("\n")
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        const m = /^READY (\d+) ([0-9.]+)$/.exec(line)
        if (!m) throw new Error(`unexpected READY line: ${line}`)
        return { port: Number(m[1]), startupMs: Number(m[2]) }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

async function measureStartup(
  dir: string,
  validator: ValidatorKind,
  routeCount: number,
): Promise<{ readonly startupMs: number; readonly rssMb: number }> {
  const scriptPath = join(dir, `startup-${validator}-${routeCount}.ts`)
  writeFileSync(scriptPath, buildStartupScript(validator, routeCount))

  const startupSamples: number[] = []
  const rssSamples: number[] = []

  for (let t = 0; t < STARTUP_TRIALS; t++) {
    const proc = Bun.spawn(["bun", "run", scriptPath], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    })
    try {
      const { port, startupMs } = await waitForReady(proc)
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      if (!res.ok) throw new Error(`health check failed: ${res.status}`)
      await res.text()
      const rssMb = await sampleRssMb(proc.pid)
      startupSamples.push(startupMs)
      rssSamples.push(rssMb)
    } finally {
      proc.kill()
      await proc.exited
    }
  }

  return {
    startupMs: round1(median(startupSamples)),
    rssMb: round1(median(rssSamples)),
  }
}

function buildRealAppScript(validator: "valibot" | "zod"): string {
  const schemaImport =
    validator === "valibot"
      ? `import * as v from ${JSON.stringify(VALIBOT_ENTRY)}`
      : `import { z } from ${JSON.stringify(ZOD_ENTRY)}`

  const schemas =
    validator === "valibot"
      ? `
const querySchema = v.object({
  region: v.optional(v.string()),
  dryRun: v.optional(v.string()),
})
const bodySchema = v.object({
  sku: v.pipe(v.string(), v.minLength(2)),
  email: v.pipe(v.string(), v.email()),
  qty: v.pipe(v.number(), v.minValue(1)),
  priority: v.boolean(),
  note: v.optional(v.string()),
})`
      : `
const querySchema = z.object({
  region: z.string().optional(),
  dryRun: z.string().optional(),
})
const bodySchema = z.object({
  sku: z.string().min(2),
  email: z.email(),
  qty: z.number().min(1),
  priority: z.boolean(),
  note: z.string().optional(),
})`

  return `
const t0 = performance.now()
import { Hyper } from ${JSON.stringify(CORE_ENTRY)}
import { authJwt } from ${JSON.stringify(AUTH_JWT_ENTRY)}
${schemaImport}
${schemas}

let loggedBytes = 0
const logSink = (line: string): void => {
  loggedBytes += line.length
}

const app = new Hyper()
  .use(async ({ req, next }) => {
    const start = performance.now()
    const res = await next()
    logSink(JSON.stringify({
      ts: Date.now(),
      method: req.method,
      path: "/api/orders/:orgId",
      status: res instanceof Response ? res.status : 200,
      ms: Number((performance.now() - start).toFixed(3)),
    }))
    return res
  })
  .use(authJwt({ secret: ${JSON.stringify(JWT_SECRET)}, issuer: "hyper-bench" }))
  .post(
    "/api/orders/:orgId",
    { query: querySchema, body: bodySchema },
    ({ params, query, body, ctx }) => ({
      orderId: "ord_12345",
      orgId: params.orgId,
      region: query.region ?? "us-east",
      user: ctx.user?.sub ?? "anon",
      sku: body.sku,
      qty: body.qty,
      priority: body.priority,
    }),
  )
  .get("/health", () => ({ ok: true, loggedBytes }))

app.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
console.log(\`READY \${app.server!.port} \${(performance.now() - t0).toFixed(2)}\`)
`
}

interface LoadStats {
  readonly rps: number
  readonly p50Ms: number
  readonly p99Ms: number
  readonly completed: number
}

/**
 * Proper HTTP/1.1 keep-alive TCP load driver (parses status + Content-Length per response;
 * never assumes a fixed frame byte length).
 */
async function runHttpLoad(
  port: number,
  rawRequest: Uint8Array,
  connections: number,
  durationMs: number,
  recordLatencies: boolean,
): Promise<LoadStats> {
  const deadline = performance.now() + durationMs
  let completed = 0
  const latencies: number[] = []
  const tStart = performance.now()

  const runConn = async (): Promise<void> => {
    let pendingBuf = new Uint8Array(0)
    let sentAt = 0
    let doneResolve!: () => void
    const donePromise = new Promise<void>((r) => {
      doneResolve = r
    })

    const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
      if (a.byteLength === 0) return b
      const out = new Uint8Array(a.byteLength + b.byteLength)
      out.set(a, 0)
      out.set(b, a.byteLength)
      return out
    }

    const findHeaderEnd = (buf: Uint8Array): number => {
      for (let i = 0; i <= buf.byteLength - 4; i++) {
        if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
          return i
        }
      }
      return -1
    }

    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        open(s) {
          sentAt = performance.now()
          s.write(rawRequest)
        },
        data(s, chunk) {
          pendingBuf = concat(pendingBuf, new Uint8Array(chunk))
          while (true) {
            const hdrEnd = findHeaderEnd(pendingBuf)
            if (hdrEnd < 0) return
            const headerStr = Buffer.from(pendingBuf.subarray(0, hdrEnd)).toString("latin1")
            const statusLineEnd = headerStr.indexOf("\r\n")
            const statusLine = statusLineEnd < 0 ? headerStr : headerStr.slice(0, statusLineEnd)
            if (!statusLine.includes(" 200 ")) {
              s.end()
              throw new Error(`unexpected HTTP response status: ${statusLine}`)
            }
            const clMatch = /content-length:\s*(\d+)/i.exec(headerStr)
            const bodyLen = clMatch ? Number.parseInt(clMatch[1]!, 10) : 0
            const frameLen = hdrEnd + 4 + bodyLen
            if (pendingBuf.byteLength < frameLen) return
            pendingBuf = pendingBuf.subarray(frameLen)

            const now = performance.now()
            completed++
            if (recordLatencies && (completed & 3) === 0) {
              latencies.push(now - sentAt)
            }
            if (now >= deadline) {
              s.end()
              doneResolve()
              return
            }
            sentAt = now
            s.write(rawRequest)
          }
        },
        close() {
          doneResolve()
        },
        error() {
          doneResolve()
        },
      },
    })

    await donePromise
    try {
      socket.end()
    } catch {
      // already closed
    }
  }

  await Promise.all(Array.from({ length: connections }, () => runConn()))
  const elapsedSec = (performance.now() - tStart) / 1000
  latencies.sort((a, b) => a - b)
  const p50Ms = latencies.length > 0 ? round3(latencies[Math.floor(latencies.length * 0.5)]!) : 0
  const p99Ms = latencies.length > 0 ? round3(latencies[Math.floor(latencies.length * 0.99)]!) : 0

  return {
    rps: Math.round(completed / elapsedSec),
    p50Ms,
    p99Ms,
    completed,
  }
}

async function measureRealAppWorkload(
  dir: string,
  validator: "valibot" | "zod",
): Promise<{
  readonly rps: number
  readonly p50Ms: number
  readonly p99Ms: number
  readonly postLoadRssMb: number
  readonly samples: readonly number[]
}> {
  const scriptPath = join(dir, `real-app-${validator}.ts`)
  writeFileSync(scriptPath, buildRealAppScript(validator))

  const token = signHs256Jwt(
    {
      sub: "usr_bench_42",
      iss: "hyper-bench",
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    JWT_SECRET,
  )
  const payload = JSON.stringify({
    sku: "HYP-400",
    email: "buyer@example.com",
    qty: 3,
    priority: true,
    note: "ship fast",
  })
  const rawReq = Buffer.from(
    [
      "POST /api/orders/org_99?region=eu-west&dryRun=false HTTP/1.1",
      "Host: 127.0.0.1",
      `Authorization: Bearer ${token}`,
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(payload)}`,
      "Connection: keep-alive",
      "",
      payload,
    ].join("\r\n"),
  )

  const proc = Bun.spawn(["bun", "run", scriptPath], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  })

  try {
    const { port } = await waitForReady(proc)
    // Verify 200 OK first
    const check = await fetch(`http://127.0.0.1:${port}/api/orders/org_99?region=eu-west`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: payload,
    })
    if (check.status !== 200) {
      throw new Error(`real-app sanity check failed: ${check.status} ${await check.text()}`)
    }
    await check.json()

    // Warmup
    await runHttpLoad(port, rawReq, WORKLOAD_CONNECTIONS, WORKLOAD_WARMUP_MS, false)

    const rpsSamples: number[] = []
    const p50Samples: number[] = []
    const p99Samples: number[] = []

    for (let t = 0; t < WORKLOAD_TRIALS; t++) {
      const stats = await runHttpLoad(
        port,
        rawReq,
        WORKLOAD_CONNECTIONS,
        WORKLOAD_DURATION_MS,
        true,
      )
      rpsSamples.push(stats.rps)
      p50Samples.push(stats.p50Ms)
      p99Samples.push(stats.p99Ms)
    }

    const postLoadRssMb = await sampleRssMb(proc.pid)
    return {
      rps: Math.round(median(rpsSamples)),
      p50Ms: round3(median(p50Samples)),
      p99Ms: round3(median(p99Samples)),
      postLoadRssMb,
      samples: rpsSamples,
    }
  } finally {
    proc.kill()
    await proc.exited
  }
}

function measureTypecheckScale(
  dir: string,
  routeCount: number,
): {
  readonly routeCount: number
  readonly bunCheckMs: number
  readonly tscMs: number
} {
  const tcDir = join(dir, "typecheck-400")
  const filePath = join(tcDir, "app-400.ts")
  const tsconfigPath = join(tcDir, "tsconfig.json")

  Bun.spawnSync(["mkdir", "-p", tcDir])

  const lines: string[] = [
    `import { Hyper, ok, notFound } from "@hyper/core"`,
    `import { createRpcClient, fetchTransport } from "@hyper/client"`,
    `import * as v from "valibot"`,
    "",
    `const NotFoundErr = v.object({ code: v.literal("not_found"), resource: v.string() })`,
    `const app = new Hyper()`,
  ]

  for (let i = 0; i < routeCount; i++) {
    lines.push(
      `  .post("/resources/r${i}/:id", {`,
      `    query: v.object({ cursor: v.optional(v.string()) }),`,
      `    body: v.object({ name: v.string(), count: v.number(), active: v.boolean(), tag: v.optional(v.string()), score: v.number() }),`,
      `    throws: { 404: NotFoundErr },`,
      `  }, ({ params, body }) => params.id === "0" ? notFound({ code: "not_found" as const, resource: "r${i}" }) : ok({ id: params.id, idx: ${i} as const, name: body.name }))`,
    )
  }

  lines.push(
    "",
    `const client = createRpcClient<typeof app>(fetchTransport({ baseUrl: "http://localhost:3000" }), { resultTypes: true })`,
    `export async function smoke(): Promise<string> {`,
    `  const r0 = await client.resources.r0({ id: "1" }).post({ body: { name: "a", count: 1, active: true, score: 10 } })`,
    `  const rLast = await client.resources.r${routeCount - 1}({ id: "2" }).post({ body: { name: "b", count: 2, active: false, score: 20 } })`,
    `  if (!r0.ok && r0.status === 404) return r0.error.resource`,
    `  if (!rLast.ok) return rLast.status === 404 ? rLast.error.resource : rLast.error.message`,
    `  return r0.ok ? r0.data.name + rLast.data.name : ""`,
    `}`,
  )

  writeFileSync(filePath, lines.join("\n"))
  writeFileSync(
    tsconfigPath,
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2024",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          exactOptionalPropertyTypes: true,
          noUncheckedIndexedAccess: true,
          paths: {
            "@hyper/core": [CORE_ENTRY],
            "@hyper/client": [CLIENT_ENTRY],
            valibot: [join(VALIBOT_PKG_DIR, "dist/index.d.mts")],
          },
        },
        include: ["app-400.ts"],
      },
      null,
      2,
    ),
  )

  const bunCheckSamples: number[] = []
  for (let i = 0; i < TYPECHECK_TRIALS; i++) {
    const t0 = performance.now()
    const res = Bun.spawnSync(["bun", "check", "--no-script", "-p", tsconfigPath], {
      cwd: tcDir,
      stdout: "pipe",
      stderr: "pipe",
    })
    const dt = performance.now() - t0
    if (res.exitCode !== 0) {
      throw new Error(
        `bun check failed on 400-route app:\n${res.stdout.toString()}\n${res.stderr.toString()}`,
      )
    }
    bunCheckSamples.push(dt)
  }

  const tscBin = join(ROOT, "node_modules/.bin/tsc")
  const tscSamples: number[] = []
  for (let i = 0; i < TYPECHECK_TRIALS; i++) {
    const t0 = performance.now()
    const res = Bun.spawnSync([tscBin, "--noEmit", "-p", tsconfigPath], {
      cwd: tcDir,
      stdout: "pipe",
      stderr: "pipe",
    })
    const dt = performance.now() - t0
    if (res.exitCode !== 0) {
      throw new Error(
        `tsc failed on 400-route app:\n${res.stdout.toString()}\n${res.stderr.toString()}`,
      )
    }
    tscSamples.push(dt)
  }

  return {
    routeCount,
    bunCheckMs: Math.round(median(bunCheckSamples)),
    tscMs: Math.round(median(tscSamples)),
  }
}

async function main(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), "hyper-bench-scale-"))
  try {
    console.log("Hyper scale & real-app benchmark suite")
    console.log(
      `  Bun ${Bun.version} | ${process.platform}/${process.arch} | ${cpus()[0]?.model ?? "unknown"}`,
    )

    const startupScale: Array<{
      readonly validator: ValidatorKind
      readonly label: string
      readonly startupMs25: number
      readonly startupMs400: number
      readonly rssMb25: number
      readonly rssMb400: number
      readonly marginalKbPerRoute: number
    }> = []

    for (const [validator, label] of [
      ["none", "No validator"],
      ["valibot", "Valibot"],
      ["zod", "Zod v4"],
    ] as const) {
      process.stdout.write(`  [startup] ${label} (25 vs 400 routes)... `)
      const r25 = await measureStartup(workDir, validator, 25)
      const r400 = await measureStartup(workDir, validator, 400)
      const marginalKbPerRoute = round1(((r400.rssMb - r25.rssMb) * 1024) / (400 - 25))
      startupScale.push({
        validator,
        label,
        startupMs25: r25.startupMs,
        startupMs400: r400.startupMs,
        rssMb25: r25.rssMb,
        rssMb400: r400.rssMb,
        marginalKbPerRoute,
      })
      console.log(
        `25r=${r25.startupMs}ms (${r25.rssMb}MB) | 400r=${r400.startupMs}ms (${r400.rssMb}MB, +${marginalKbPerRoute} kB/route)`,
      )
    }

    const realAppWorkload: Array<{
      readonly validator: "valibot" | "zod"
      readonly label: string
      readonly rps: number
      readonly p50Ms: number
      readonly p99Ms: number
      readonly postLoadRssMb: number
      readonly samples: readonly number[]
    }> = []

    for (const [validator, label] of [
      ["valibot", "Hyper + authJwt + Valibot + JSON logger"],
      ["zod", "Hyper + authJwt + Zod v4 + JSON logger"],
    ] as const) {
      process.stdout.write(`  [real-app] ${label}... `)
      const res = await measureRealAppWorkload(workDir, validator)
      realAppWorkload.push({ validator, label, ...res })
      console.log(
        `${res.rps.toLocaleString()} req/s (p50=${res.p50Ms}ms, p99=${res.p99Ms}ms, RSS=${res.postLoadRssMb}MB)`,
      )
    }

    process.stdout.write("  [typecheck] 400-route typed Hyper + createRpcClient... ")
    const typecheckScale = measureTypecheckScale(workDir, 400)
    console.log(`bun check=${typecheckScale.bunCheckMs}ms | tsc=${typecheckScale.tscMs}ms`)

    const data = {
      date: new Date().toISOString().slice(0, 10),
      bunVersion: Bun.version,
      platform: `${process.platform}/${process.arch}`,
      cpuModel: cpus()[0]?.model ?? "unknown",
      cpuCores: cpus().length,
      gitSha: getGitSha(),
      versions: {
        valibot: readPkgVersion(VALIBOT_PKG_DIR),
        zod: readPkgVersion(ZOD_PKG_DIR),
      },
      workloadConfig: {
        connections: WORKLOAD_CONNECTIONS,
        warmupMs: WORKLOAD_WARMUP_MS,
        durationMs: WORKLOAD_DURATION_MS,
        trials: WORKLOAD_TRIALS,
      },
      startupScale,
      realAppWorkload,
      typecheckScale,
    }

    writeFileSync(OUT_PATH, `${JSON.stringify(data, null, 2)}\n`)
    console.log(`\nWrote ${OUT_PATH}`)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

await main()
