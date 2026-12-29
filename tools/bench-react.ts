#!/usr/bin/env bun
/**
 * Reproducible React 19 SSR benchmark suite across HTTP frameworks.
 *
 * Measures two identical React 19 server-rendering scenarios per framework using
 * the exact same `Page` component tree (dynamic `:id` param, `?tab=...` query,
 * header/nav, and 24 structured card rows — ~4.5 KB of real HTML output):
 *
 *   1. Static SSR    (`GET /users/42?tab=overview`)
 *      - Hyper:   `@hyper/react/server` `renderHtml(<Page ... />)`
 *      - Others:  `renderToStaticMarkup(<Page ... />)` with `<!doctype html>`
 *   2. Streaming SSR (`GET /stream/42?tab=overview`)
 *      - Hyper:   `@hyper/react/server` `renderStream(<Page ... />, { signal: req.signal })`
 *      - Bun:     `renderToReadableStream(<Page ... />, { signal: req.signal })`
 *      - Node.js: idiomatic `renderToPipeableStream(<Page ... />)` (`onShellReady` pipe)
 *
 * Competitors (identical React 19.3.1 + `NODE_ENV=production` on the same machine):
 *   - Hyper        (`@hyper/core` + `@hyper/react/server`, Bun)
 *   - Elysia v2 RC (`elysia@2.0.0-rc.13`, Bun)
 *   - Elysia       (`elysia@1.4.34`, Bun)
 *   - Hono         (`hono@5.0.5`, Bun)
 *   - h3           (`h3@2.0.0-beta.5`, Bun)
 *   - Fastify      (`fastify@5.12.10`, Node.js)
 *   - Express      (`express@5.3.0`, Node.js)
 *
 * Writes results with git SHA, runtime versions, and pinned package versions to:
 *   `apps/website/lib/react-benchmark-data.json`
 *
 * Run: `bun run bench:react`
 */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { cpus, tmpdir } from "node:os"
import { join, resolve } from "node:path"

const ROOT = resolve(import.meta.dir, "..")
const OUT_PATH = join(ROOT, "apps/website/lib/react-benchmark-data.json")
const CORE_ENTRY = join(ROOT, "packages/core/src/index.ts")
const REACT_SERVER_ENTRY = join(ROOT, "packages/react/src/server.ts")

const WORKDIR = join(tmpdir(), "hyper-react-bench")
const DEPS_DIR = join(WORKDIR, "deps")
const ELYSIA_V2_DIR = join(DEPS_DIR, "elysia-v2")
const APPS_DIR = join(WORKDIR, "apps")

const TRIALS = Math.max(1, Number(process.env.REACT_BENCH_TRIALS ?? "3"))
const WARMUP_MS = Math.max(200, Number(process.env.REACT_BENCH_WARMUP_MS ?? "1000"))
const DURATION_MS = Math.max(500, Number(process.env.REACT_BENCH_DURATION_MS ?? "3000"))
const CONNECTIONS = Math.max(1, Number(process.env.REACT_BENCH_CONNS ?? "32"))
const COOLDOWN_MS = Math.max(0, Number(process.env.REACT_BENCH_COOLDOWN_MS ?? "2500"))
const SCENARIO_COOLDOWN_MS = Math.max(
  0,
  Number(process.env.REACT_BENCH_SCENARIO_COOLDOWN_MS ?? "1000"),
)
const LATENCY_RESERVOIR_SIZE = 16_384

const PINNED_VERSIONS = {
  react: "19.3.1",
  "react-dom": "19.3.1",
  elysia: "1.4.34",
  "elysia-v2": "2.0.0-rc.13",
  hono: "5.0.5",
  h3: "2.0.0-beta.5",
  fastify: "5.12.10",
  express: "5.3.0",
} as const

// ---------------------------------------------------------------------------
// HTTP/1.1 framing parser (supports both Content-Length and chunked transfer)
// ---------------------------------------------------------------------------

const CL_BYTES = new TextEncoder().encode("content-length:")
const TE_BYTES = new TextEncoder().encode("transfer-encoding:")
const CHUNKED_BYTES = new TextEncoder().encode("chunked")
const STATUS_200 = new TextEncoder().encode("200")

function hasAsciiCaseInsensitive(
  data: Uint8Array,
  start: number,
  end: number,
  needle: Uint8Array,
): boolean {
  const nLen = needle.length
  outer: for (let i = start; i + nLen <= end; i++) {
    for (let k = 0; k < nLen; k++) {
      if ((data[i + k]! | 32) !== needle[k]!) continue outer
    }
    return true
  }
  return false
}

/**
 * Returns the byte offset immediately past a complete HTTP/1.1 response
 * starting at `start`, `-1` if more bytes are needed, or `-2` on framing error.
 */
function findResponseEnd(data: Uint8Array, start: number, end: number): number {
  let headerEnd = -1
  for (let i = start; i + 3 < end; i++) {
    if (data[i] === 13 && data[i + 1] === 10 && data[i + 2] === 13 && data[i + 3] === 10) {
      headerEnd = i
      break
    }
  }
  if (headerEnd === -1) return -1

  // Verify status 200 on status line ("HTTP/1.1 200 ...")
  if (headerEnd - start < 12) return -2
  if (
    data[start + 9] !== STATUS_200[0] ||
    data[start + 10] !== STATUS_200[1] ||
    data[start + 11] !== STATUS_200[2]
  ) {
    return -2
  }

  let contentLen = -1
  let isChunked = false

  let lineStart = start
  while (lineStart < headerEnd) {
    let lineEnd = lineStart
    while (lineEnd < headerEnd && data[lineEnd] !== 13) lineEnd++

    if (lineEnd - lineStart >= CL_BYTES.length) {
      let match = true
      for (let k = 0; k < CL_BYTES.length; k++) {
        if ((data[lineStart + k]! | 32) !== CL_BYTES[k]!) {
          match = false
          break
        }
      }
      if (match) {
        let p = lineStart + CL_BYTES.length
        while (p < lineEnd && (data[p] === 32 || data[p] === 9)) p++
        let n = 0
        let digits = 0
        while (p < lineEnd) {
          const c = data[p]!
          if (c >= 48 && c <= 57) {
            n = n * 10 + (c - 48)
            digits++
            p++
          } else {
            break
          }
        }
        if (digits > 0) contentLen = n
      }
    }

    if (!isChunked && lineEnd - lineStart >= TE_BYTES.length) {
      let match = true
      for (let k = 0; k < TE_BYTES.length; k++) {
        if ((data[lineStart + k]! | 32) !== TE_BYTES[k]!) {
          match = false
          break
        }
      }
      if (
        match &&
        hasAsciiCaseInsensitive(data, lineStart + TE_BYTES.length, lineEnd, CHUNKED_BYTES)
      ) {
        isChunked = true
      }
    }

    lineStart = lineEnd + 2
  }

  const bodyStart = headerEnd + 4
  if (contentLen >= 0) {
    const total = bodyStart + contentLen
    return total <= end ? total : -1
  }

  if (isChunked) {
    let pos = bodyStart
    while (true) {
      // Find CRLF terminating chunk-size line
      let crlf = -1
      for (let i = pos; i + 1 < end; i++) {
        if (data[i] === 13 && data[i + 1] === 10) {
          crlf = i
          break
        }
      }
      if (crlf === -1) return -1

      // Parse hex chunk size (ignoring optional ";ext=val")
      let size = 0
      let hexDigits = 0
      for (let i = pos; i < crlf; i++) {
        const c = data[i]!
        if (c === 59 || c === 32 || c === 9) break // ';' or whitespace
        if (c >= 48 && c <= 57) size = size * 16 + (c - 48)
        else if (c >= 97 && c <= 102) size = size * 16 + (c - 87)
        else if (c >= 65 && c <= 70) size = size * 16 + (c - 55)
        else return -2
        hexDigits++
      }
      if (hexDigits === 0) return -2

      pos = crlf + 2
      if (size === 0) {
        // Final CRLF (or empty trailer section ending in CRLF)
        if (pos + 2 > end) return -1
        if (data[pos] === 13 && data[pos + 1] === 10) return pos + 2
        // Trailer headers terminated by \r\n\r\n
        for (let i = pos; i + 3 < end; i++) {
          if (data[i] === 13 && data[i + 1] === 10 && data[i + 2] === 13 && data[i + 3] === 10) {
            return i + 4
          }
        }
        return -1
      }

      // Chunk data + trailing CRLF
      if (pos + size + 2 > end) return -1
      if (data[pos + size] !== 13 || data[pos + size + 1] !== 10) return -2
      pos += size + 2
    }
  }

  return -2
}

interface LoadResult {
  readonly rps: number
  readonly requests: number
  readonly errors: number
  readonly p50Ms: number
  readonly p99Ms: number
}

async function runHttpLoad(
  port: number,
  path: string,
  connections: number,
  warmupMs: number,
  durationMs: number,
): Promise<LoadResult> {
  const reqBytes = new TextEncoder().encode(
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`,
  )

  let recording = false
  let done = false
  let requests = 0
  let errors = 0
  let latencySeen = 0
  const latencies = new Float64Array(LATENCY_RESERVOIR_SIZE)
  let rng = 0x9e3779b9

  const recordLatency = (ns: number): void => {
    latencySeen++
    const ms = ns / 1_000_000
    if (latencySeen <= LATENCY_RESERVOIR_SIZE) {
      latencies[latencySeen - 1] = ms
    } else {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0
      const idx = rng % latencySeen
      if (idx < LATENCY_RESERVOIR_SIZE) latencies[idx] = ms
    }
  }

  interface ConnState {
    buf: Uint8Array
    len: number
    sentAt: number
    closed: boolean
  }

  const sockets: Array<{ end(): void }> = []
  let connected = 0
  let resolveReady: (() => void) | null = null
  const ready = new Promise<void>((r) => {
    resolveReady = r
  })

  for (let i = 0; i < connections; i++) {
    const state: ConnState = {
      buf: new Uint8Array(65_536),
      len: 0,
      sentAt: 0,
      closed: false,
    }
    const sock = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        open(s) {
          connected++
          if (connected === connections) resolveReady?.()
          state.sentAt = Bun.nanoseconds()
          s.write(reqBytes)
        },
        data(s, chunk) {
          if (done) return
          const needed = state.len + chunk.byteLength
          if (needed > state.buf.byteLength) {
            let nextCap = state.buf.byteLength * 2
            while (nextCap < needed) nextCap *= 2
            const next = new Uint8Array(nextCap)
            next.set(state.buf.subarray(0, state.len))
            state.buf = next
          }
          state.buf.set(chunk, state.len)
          state.len += chunk.byteLength

          let offset = 0
          while (offset < state.len) {
            const endPos = findResponseEnd(state.buf, offset, state.len)
            if (endPos === -1) break
            if (endPos === -2) {
              errors++
              state.len = 0
              s.end()
              return
            }
            const elapsedNs = Bun.nanoseconds() - state.sentAt
            if (recording) {
              requests++
              recordLatency(elapsedNs)
            }
            offset = endPos
            if (!done) {
              state.sentAt = Bun.nanoseconds()
              s.write(reqBytes)
            }
          }

          if (offset > 0) {
            if (offset < state.len) {
              state.buf.copyWithin(0, offset, state.len)
            }
            state.len -= offset
          }
        },
        error() {
          if (!done) errors++
        },
        close() {
          state.closed = true
        },
      },
    })
    sockets.push(sock)
  }

  await ready
  await Bun.sleep(warmupMs)
  recording = true
  const t0 = Bun.nanoseconds()
  await Bun.sleep(durationMs)
  const elapsedSec = (Bun.nanoseconds() - t0) / 1e9
  recording = false
  done = true

  for (const s of sockets) {
    try {
      s.end()
    } catch {
      // ignore close races
    }
  }

  if (errors > 0) {
    throw new Error(`HTTP load client observed ${errors} framing/status errors on ${path}`)
  }

  const count = Math.min(latencySeen, LATENCY_RESERVOIR_SIZE)
  const sample = Array.from(latencies.subarray(0, count)).sort((a, b) => a - b)
  const p50Ms = count > 0 ? sample[Math.floor(count * 0.5)]! : 0
  const p99Ms = count > 0 ? sample[Math.min(count - 1, Math.floor(count * 0.99))]! : 0

  return {
    rps: Math.round(requests / elapsedSec),
    requests,
    errors,
    p50Ms: round3(p50Ms),
    p99Ms: round3(p99Ms),
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function shuffle<T>(items: readonly T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

function getGitSha(): string {
  const proc = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: ROOT, stdout: "pipe" })
  return proc.stdout.toString().trim() || "unknown"
}

function getNodeVersion(): string {
  const nodeBin = Bun.which("node") ?? "node"
  const proc = Bun.spawnSync([nodeBin, "--version"], { stdout: "pipe" })
  const out = new TextDecoder().decode(proc.stdout).trim().replace(/^v/, "")
  return out || "unknown"
}

async function readPkgVersion(pkgJsonPath: string): Promise<string> {
  try {
    const raw = JSON.parse(await readFile(pkgJsonPath, "utf8")) as { version?: string }
    return raw.version ?? "unknown"
  } catch {
    return "unknown"
  }
}

async function sampleRssMb(pid: number): Promise<number> {
  const proc = Bun.spawn(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe" })
  const txt = (await new Response(proc.stdout).text()).trim()
  await proc.exited
  const kb = Number.parseInt(txt, 10)
  return Number.isFinite(kb) ? round1(kb / 1024) : 0
}

// ---------------------------------------------------------------------------
// Isolated competitor install & shared React 19 component generation
// ---------------------------------------------------------------------------

async function ensureDependencies(): Promise<void> {
  await mkdir(DEPS_DIR, { recursive: true })
  await mkdir(APPS_DIR, { recursive: true })

  const requiredFiles = [
    "node_modules/react/package.json",
    "node_modules/react-dom/package.json",
    "node_modules/elysia/package.json",
    "node_modules/hono/package.json",
    "node_modules/h3/package.json",
    "node_modules/fastify/package.json",
    "node_modules/express/package.json",
  ]
  const allPresent = (await Promise.all(requiredFiles.map((f) => exists(join(DEPS_DIR, f))))).every(
    Boolean,
  )

  if (!allPresent) {
    console.log("Installing React 19 & competitor frameworks into isolated temp dir...")
    await writeFile(
      join(DEPS_DIR, "package.json"),
      JSON.stringify(
        {
          name: "hyper-react-bench-deps",
          private: true,
          type: "module",
          dependencies: {
            react: PINNED_VERSIONS.react,
            "react-dom": PINNED_VERSIONS["react-dom"],
            elysia: PINNED_VERSIONS.elysia,
            hono: PINNED_VERSIONS.hono,
            h3: PINNED_VERSIONS.h3,
            fastify: PINNED_VERSIONS.fastify,
            express: PINNED_VERSIONS.express,
          },
        },
        null,
        2,
      ),
    )
    const proc = Bun.spawn(["bun", "install", "--no-save"], {
      cwd: DEPS_DIR,
      stdout: "pipe",
      stderr: "pipe",
    })
    if ((await proc.exited) !== 0) {
      throw new Error(`bun install deps failed:\n${await new Response(proc.stderr).text()}`)
    }
  }

  if (
    !(await exists(join(ELYSIA_V2_DIR, "node_modules/elysia/package.json"))) ||
    !(await exists(join(ELYSIA_V2_DIR, "node_modules/react/package.json")))
  ) {
    console.log("Installing Elysia v2 RC + React 19 into isolated temp dir...")
    await mkdir(ELYSIA_V2_DIR, { recursive: true })
    await writeFile(
      join(ELYSIA_V2_DIR, "package.json"),
      JSON.stringify(
        {
          name: "hyper-react-bench-elysia-v2",
          private: true,
          type: "module",
          dependencies: {
            react: PINNED_VERSIONS.react,
            "react-dom": PINNED_VERSIONS["react-dom"],
            elysia: PINNED_VERSIONS["elysia-v2"],
          },
        },
        null,
        2,
      ),
    )
    const proc = Bun.spawn(["bun", "install", "--no-save"], {
      cwd: ELYSIA_V2_DIR,
      stdout: "pipe",
      stderr: "pipe",
    })
    if ((await proc.exited) !== 0) {
      throw new Error(`bun install elysia-v2 failed:\n${await new Response(proc.stderr).text()}`)
    }
  }
}

/**
 * Shared realistic React 19 Page component rendered identically by every framework.
 * Written in pure `createElement` JS so both Bun and Node.js run the exact same file
 * without needing a JSX transpiler on Node.js.
 */
function buildSharedPageSource(reactImport: string): string {
  return `import { createElement as h } from ${JSON.stringify(reactImport)}

const ITEMS = Array.from({ length: 24 }, (_, idx) => ({
  id: idx + 1,
  title: \`Item \${idx + 1}\`,
  region: idx % 3 === 0 ? "iad" : idx % 3 === 1 ? "fra" : "sin",
  latencyMs: 12 + (idx % 9) * 3,
  healthy: idx % 7 !== 0,
}))

export function UserDashboardPage({ id, tab }) {
  return h(
    "html",
    { lang: "en" },
    h(
      "head",
      null,
      h("meta", { charSet: "utf-8" }),
      h("title", null, \`User #\${id} — \${tab}\`),
    ),
    h(
      "body",
      { "data-tab": tab },
      h(
        "header",
        null,
        h("h1", null, \`User #\${id}\`),
        h("p", null, \`Active view: tab=\${tab}\`),
        h(
          "nav",
          null,
          h("a", { href: \`/users/\${id}?tab=overview\` }, "Overview"),
          h("a", { href: \`/users/\${id}?tab=activity\` }, "Activity"),
          h("a", { href: \`/users/\${id}?tab=settings\` }, "Settings"),
        ),
      ),
      h(
        "main",
        null,
        h(
          "ul",
          { className: "grid" },
          ITEMS.map((item) =>
            h(
              "li",
              { key: item.id, "data-region": item.region },
              h("strong", null, item.title),
              h("span", null, \` \${item.region} · \${item.latencyMs}ms · \`),
              h("em", null, item.healthy ? "ok" : "degraded"),
            ),
          ),
        ),
      ),
    ),
  )
}
`
}

interface FrameworkTarget {
  readonly id: string
  readonly name: string
  readonly runtime: "Bun" | "Node.js"
  readonly version: string
  readonly cmd: readonly string[]
  readonly cwd: string
}

async function generateServers(): Promise<readonly FrameworkTarget[]> {
  const sharedPagePath = join(DEPS_DIR, "shared-page.mjs")
  await writeFile(sharedPagePath, buildSharedPageSource("react"))

  const elysiaV2PagePath = join(ELYSIA_V2_DIR, "shared-page.mjs")
  await writeFile(elysiaV2PagePath, buildSharedPageSource("react"))

  // 1. Hyper (@hyper/core + @hyper/react/server)
  const hyperFile = join(DEPS_DIR, "server-hyper.ts")
  await writeFile(
    hyperFile,
    `import { createElement as h } from "react"
import { Hyper } from ${JSON.stringify(CORE_ENTRY)}
import { renderHtml, renderStream } from ${JSON.stringify(REACT_SERVER_ENTRY)}
import { UserDashboardPage } from "./shared-page.mjs"

const port = Number(process.env.PORT ?? "3000")
const app = new Hyper()
  .get("/users/:id", ({ params, query }) =>
    renderHtml(h(UserDashboardPage, { id: params.id, tab: query.tab ?? "overview" })),
  )
  .get("/stream/:id", ({ params, query, req }) =>
    renderStream(h(UserDashboardPage, { id: params.id, tab: query.tab ?? "overview" }), {
      signal: req.signal,
    }),
  )

await app.listen({ port, hostname: "127.0.0.1" })
`,
  )

  // 2. Elysia v2 RC (Bun)
  const elysiaV2File = join(ELYSIA_V2_DIR, "server-elysia-v2.ts")
  await writeFile(
    elysiaV2File,
    `import { createElement as h } from "react"
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server"
import { Elysia } from "elysia"
import { UserDashboardPage } from "./shared-page.mjs"

const HTML_HEADERS = { "content-type": "text/html; charset=utf-8" }
const port = Number(process.env.PORT ?? "3000")

new Elysia()
  .get("/users/:id", ({ params, query }) => {
    const markup = renderToStaticMarkup(
      h(UserDashboardPage, { id: params.id, tab: query.tab ?? "overview" }),
    )
    return new Response("<!doctype html>" + markup, { headers: HTML_HEADERS })
  })
  .get("/stream/:id", async ({ params, query, request }) => {
    const stream = await renderToReadableStream(
      h(UserDashboardPage, { id: params.id, tab: query.tab ?? "overview" }),
      { signal: request.signal },
    )
    return new Response(stream, { headers: HTML_HEADERS })
  })
  .listen({ port, hostname: "127.0.0.1" })
`,
  )

  // 3. Elysia v1 (Bun)
  const elysiaFile = join(DEPS_DIR, "server-elysia.ts")
  await writeFile(
    elysiaFile,
    `import { createElement as h } from "react"
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server"
import { Elysia } from "elysia"
import { UserDashboardPage } from "./shared-page.mjs"

const HTML_HEADERS = { "content-type": "text/html; charset=utf-8" }
const port = Number(process.env.PORT ?? "3000")

new Elysia()
  .get("/users/:id", ({ params, query }) => {
    const markup = renderToStaticMarkup(
      h(UserDashboardPage, { id: params.id, tab: query.tab ?? "overview" }),
    )
    return new Response("<!doctype html>" + markup, { headers: HTML_HEADERS })
  })
  .get("/stream/:id", async ({ params, query, request }) => {
    const stream = await renderToReadableStream(
      h(UserDashboardPage, { id: params.id, tab: query.tab ?? "overview" }),
      { signal: request.signal },
    )
    return new Response(stream, { headers: HTML_HEADERS })
  })
  .listen({ port, hostname: "127.0.0.1" })
`,
  )

  // 4. Hono (Bun)
  const honoFile = join(DEPS_DIR, "server-hono.ts")
  await writeFile(
    honoFile,
    `import { createElement as h } from "react"
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server"
import { Hono } from "hono"
import { UserDashboardPage } from "./shared-page.mjs"

const HTML_HEADERS = { "content-type": "text/html; charset=utf-8" }
const port = Number(process.env.PORT ?? "3000")

const app = new Hono()
app.get("/users/:id", (c) => {
  const markup = renderToStaticMarkup(
    h(UserDashboardPage, { id: c.req.param("id"), tab: c.req.query("tab") ?? "overview" }),
  )
  return new Response("<!doctype html>" + markup, { headers: HTML_HEADERS })
})
app.get("/stream/:id", async (c) => {
  const stream = await renderToReadableStream(
    h(UserDashboardPage, { id: c.req.param("id"), tab: c.req.query("tab") ?? "overview" }),
    { signal: c.req.raw.signal },
  )
  return new Response(stream, { headers: HTML_HEADERS })
})

Bun.serve({ port, hostname: "127.0.0.1", fetch: app.fetch })
`,
  )

  // 5. h3 (Bun)
  const h3File = join(DEPS_DIR, "server-h3.ts")
  await writeFile(
    h3File,
    `import { createElement as h } from "react"
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server"
import { H3, getQuery, getRouterParam } from "h3"
import { UserDashboardPage } from "./shared-page.mjs"

const HTML_HEADERS = { "content-type": "text/html; charset=utf-8" }
const port = Number(process.env.PORT ?? "3000")

const app = new H3()
app.get("/users/:id", (event) => {
  const id = getRouterParam(event, "id") ?? ""
  const q = getQuery(event)
  const tab = typeof q.tab === "string" ? q.tab : "overview"
  const markup = renderToStaticMarkup(h(UserDashboardPage, { id, tab }))
  return new Response("<!doctype html>" + markup, { headers: HTML_HEADERS })
})
app.get("/stream/:id", async (event) => {
  const id = getRouterParam(event, "id") ?? ""
  const q = getQuery(event)
  const tab = typeof q.tab === "string" ? q.tab : "overview"
  const stream = await renderToReadableStream(h(UserDashboardPage, { id, tab }), {
    signal: event.req.signal,
  })
  return new Response(stream, { headers: HTML_HEADERS })
})

Bun.serve({ port, hostname: "127.0.0.1", fetch: app.fetch })
`,
  )

  // 6. Fastify (Node.js — idiomatic renderToStaticMarkup + renderToPipeableStream)
  const fastifyFile = join(DEPS_DIR, "server-fastify.mjs")
  await writeFile(
    fastifyFile,
    `import { createElement as h } from "react"
import { renderToPipeableStream, renderToStaticMarkup } from "react-dom/server"
import Fastify from "fastify"
import { UserDashboardPage } from "./shared-page.mjs"

const port = Number(process.env.PORT ?? "3000")
const app = Fastify({ logger: false })

app.get("/users/:id", (req, reply) => {
  const id = req.params.id
  const tab = typeof req.query.tab === "string" ? req.query.tab : "overview"
  const markup = renderToStaticMarkup(h(UserDashboardPage, { id, tab }))
  return reply.type("text/html; charset=utf-8").send("<!doctype html>" + markup)
})

app.get("/stream/:id", (req, reply) => {
  const id = req.params.id
  const tab = typeof req.query.tab === "string" ? req.query.tab : "overview"
  reply.hijack()
  const raw = reply.raw
  const { pipe, abort } = renderToPipeableStream(h(UserDashboardPage, { id, tab }), {
    onShellReady() {
      raw.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      pipe(raw)
    },
    onShellError() {
      raw.writeHead(500, { "content-type": "text/html; charset=utf-8" })
      raw.end("<!doctype html><h1>Internal Server Error</h1>")
    },
    onError() {},
  })
  raw.on("close", () => {
    if (!raw.writableEnded) abort()
  })
})

await app.listen({ port, host: "127.0.0.1" })
`,
  )

  // 7. Express (Node.js — idiomatic renderToStaticMarkup + renderToPipeableStream)
  const expressFile = join(DEPS_DIR, "server-express.mjs")
  await writeFile(
    expressFile,
    `import { createElement as h } from "react"
import { renderToPipeableStream, renderToStaticMarkup } from "react-dom/server"
import express from "express"
import { UserDashboardPage } from "./shared-page.mjs"

const port = Number(process.env.PORT ?? "3000")
const app = express()
app.disable("x-powered-by")

app.get("/users/:id", (req, res) => {
  const id = req.params.id
  const tab = typeof req.query.tab === "string" ? req.query.tab : "overview"
  const markup = renderToStaticMarkup(h(UserDashboardPage, { id, tab }))
  res.type("text/html; charset=utf-8").send("<!doctype html>" + markup)
})

app.get("/stream/:id", (req, res) => {
  const id = req.params.id
  const tab = typeof req.query.tab === "string" ? req.query.tab : "overview"
  const { pipe, abort } = renderToPipeableStream(h(UserDashboardPage, { id, tab }), {
    onShellReady() {
      res.status(200).type("text/html; charset=utf-8")
      pipe(res)
    },
    onShellError() {
      res.status(500).type("text/html; charset=utf-8").send("<!doctype html><h1>Internal Server Error</h1>")
    },
    onError() {},
  })
  res.on("close", () => {
    if (!res.writableEnded) abort()
  })
})

app.listen(port, "127.0.0.1")
`,
  )

  const [hyperVer, elysiaV2Ver, elysiaVer, honoVer, h3Ver, fastifyVer, expressVer] =
    await Promise.all([
      readPkgVersion(join(ROOT, "packages/core/package.json")),
      readPkgVersion(join(ELYSIA_V2_DIR, "node_modules/elysia/package.json")),
      readPkgVersion(join(DEPS_DIR, "node_modules/elysia/package.json")),
      readPkgVersion(join(DEPS_DIR, "node_modules/hono/package.json")),
      readPkgVersion(join(DEPS_DIR, "node_modules/h3/package.json")),
      readPkgVersion(join(DEPS_DIR, "node_modules/fastify/package.json")),
      readPkgVersion(join(DEPS_DIR, "node_modules/express/package.json")),
    ])

  return [
    {
      id: "hyper",
      name: "Hyper",
      runtime: "Bun",
      version: hyperVer,
      cmd: ["bun", "run", hyperFile],
      cwd: DEPS_DIR,
    },
    {
      id: "elysia-v2",
      name: "Elysia v2 RC",
      runtime: "Bun",
      version: elysiaV2Ver,
      cmd: ["bun", "run", elysiaV2File],
      cwd: ELYSIA_V2_DIR,
    },
    {
      id: "elysia",
      name: "Elysia",
      runtime: "Bun",
      version: elysiaVer,
      cmd: ["bun", "run", elysiaFile],
      cwd: DEPS_DIR,
    },
    {
      id: "hono",
      name: "Hono",
      runtime: "Bun",
      version: honoVer,
      cmd: ["bun", "run", honoFile],
      cwd: DEPS_DIR,
    },
    {
      id: "h3",
      name: "h3",
      runtime: "Bun",
      version: h3Ver,
      cmd: ["bun", "run", h3File],
      cwd: DEPS_DIR,
    },
    {
      id: "fastify",
      name: "Fastify",
      runtime: "Node.js",
      version: fastifyVer,
      cmd: ["node", fastifyFile],
      cwd: DEPS_DIR,
    },
    {
      id: "express",
      name: "Express",
      runtime: "Node.js",
      version: expressVer,
      cmd: ["node", expressFile],
      cwd: DEPS_DIR,
    },
  ]
}

// ---------------------------------------------------------------------------
// Server lifecycle + strict preflight validation
// ---------------------------------------------------------------------------

let nextPort = 41_200

async function waitForServerAndVerify(
  port: number,
  targetName: string,
): Promise<{ staticBytes: number; streamBytes: number }> {
  const deadline = Date.now() + 10_000
  let lastErr: unknown
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/users/42?tab=overview`)
      if (res.status === 200) {
        const ct = res.headers.get("content-type") ?? ""
        const html = await res.text()
        if (!ct.toLowerCase().includes("text/html")) {
          throw new Error(`${targetName} /users/42 bad content-type: ${ct}`)
        }
        if (
          !html.toLowerCase().startsWith("<!doctype html>") ||
          !html.includes("User #42") ||
          !html.includes("tab=overview") ||
          !html.includes("Item 24")
        ) {
          throw new Error(`${targetName} /users/42 unexpected HTML body (${html.length} bytes)`)
        }

        const streamRes = await fetch(`http://127.0.0.1:${port}/stream/42?tab=overview`)
        if (streamRes.status !== 200) {
          throw new Error(`${targetName} /stream/42 returned status ${streamRes.status}`)
        }
        const streamCt = streamRes.headers.get("content-type") ?? ""
        const streamHtml = await streamRes.text()
        if (!streamCt.toLowerCase().includes("text/html")) {
          throw new Error(`${targetName} /stream/42 bad content-type: ${streamCt}`)
        }
        if (
          !streamHtml.toLowerCase().startsWith("<!doctype html>") ||
          !streamHtml.includes("User #42") ||
          !streamHtml.includes("tab=overview") ||
          !streamHtml.includes("Item 24")
        ) {
          throw new Error(
            `${targetName} /stream/42 unexpected HTML body (${streamHtml.length} bytes)`,
          )
        }
        return {
          staticBytes: Buffer.byteLength(html, "utf8"),
          streamBytes: Buffer.byteLength(streamHtml, "utf8"),
        }
      }
      lastErr = new Error(`status ${res.status}`)
    } catch (err) {
      lastErr = err
    }
    await Bun.sleep(50)
  }
  throw new Error(`Timed out waiting for ${targetName} on port ${port}: ${String(lastErr)}`)
}

interface TrialMeasurement {
  readonly staticRps: number
  readonly staticP50Ms: number
  readonly staticP99Ms: number
  readonly streamRps: number
  readonly streamP50Ms: number
  readonly streamP99Ms: number
  readonly rssMb: number
  readonly staticBytes: number
  readonly streamBytes: number
}

async function runSingleTrial(target: FrameworkTarget): Promise<TrialMeasurement> {
  const port = nextPort++
  const proc = Bun.spawn([...target.cmd], {
    cwd: target.cwd,
    env: { ...process.env, NODE_ENV: "production", PORT: String(port) },
    stdout: "ignore",
    stderr: "pipe",
  })

  try {
    const { staticBytes, streamBytes } = await waitForServerAndVerify(port, target.name)

    const staticRes = await runHttpLoad(
      port,
      "/users/42?tab=overview",
      CONNECTIONS,
      WARMUP_MS,
      DURATION_MS,
    )

    if (SCENARIO_COOLDOWN_MS > 0) await Bun.sleep(SCENARIO_COOLDOWN_MS)

    const streamRes = await runHttpLoad(
      port,
      "/stream/42?tab=overview",
      CONNECTIONS,
      WARMUP_MS,
      DURATION_MS,
    )

    const rssMb = await sampleRssMb(proc.pid)

    return {
      staticRps: staticRes.rps,
      staticP50Ms: staticRes.p50Ms,
      staticP99Ms: staticRes.p99Ms,
      streamRps: streamRes.rps,
      streamP50Ms: streamRes.p50Ms,
      streamP99Ms: streamRes.p99Ms,
      rssMb,
      staticBytes,
      streamBytes,
    }
  } finally {
    proc.kill("SIGKILL")
    await proc.exited
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const gitSha = getGitSha()
  const nodeVersion = getNodeVersion()
  await ensureDependencies()
  const targets = await generateServers()
  const reactVer = await readPkgVersion(join(DEPS_DIR, "node_modules/react/package.json"))

  console.log(
    `\nReact ${reactVer} SSR Benchmark (${TRIALS} shuffled trials × ${DURATION_MS}ms, ${CONNECTIONS} keep-alive conns, NODE_ENV=production)\n`,
  )

  const trialsById = new Map<string, TrialMeasurement[]>()
  for (const t of targets) trialsById.set(t.id, [])

  for (let trial = 1; trial <= TRIALS; trial++) {
    const order = shuffle(targets)
    console.log(`--- Trial ${trial}/${TRIALS}: ${order.map((t) => t.name).join(" → ")} ---`)
    for (let i = 0; i < order.length; i++) {
      const target = order[i]!
      const m = await runSingleTrial(target)
      trialsById.get(target.id)!.push(m)
      console.log(
        `  ${target.name.padEnd(13)} (${target.runtime.padEnd(7)}) | static: ${String(m.staticRps).padStart(7)} req/s (p99 ${m.staticP99Ms.toFixed(2)}ms) | stream: ${String(m.streamRps).padStart(7)} req/s (p99 ${m.streamP99Ms.toFixed(2)}ms) | RSS: ${m.rssMb.toFixed(1)} MB`,
      )
      if (COOLDOWN_MS > 0 && !(trial === TRIALS && i === order.length - 1)) {
        await Bun.sleep(COOLDOWN_MS)
      }
    }
  }

  const results = targets
    .map((target) => {
      const trials = trialsById.get(target.id)!
      return {
        id: target.id,
        name: target.name,
        runtime: target.runtime,
        version: target.version,
        staticSsr: {
          rps: Math.round(median(trials.map((t) => t.staticRps))),
          p50Ms: round3(median(trials.map((t) => t.staticP50Ms))),
          p99Ms: round3(median(trials.map((t) => t.staticP99Ms))),
          bytes: trials[0]!.staticBytes,
          samples: trials.map((t) => t.staticRps),
        },
        streamingSsr: {
          rps: Math.round(median(trials.map((t) => t.streamRps))),
          p50Ms: round3(median(trials.map((t) => t.streamP50Ms))),
          p99Ms: round3(median(trials.map((t) => t.streamP99Ms))),
          bytes: trials[0]!.streamBytes,
          samples: trials.map((t) => t.streamRps),
        },
        rssMb: round1(median(trials.map((t) => t.rssMb))),
      }
    })
    .sort((a, b) => b.streamingSsr.rps - a.streamingSsr.rps)

  const report = {
    generatedAt: new Date().toISOString(),
    gitSha,
    hardware: `${cpus()[0]?.model ?? "unknown"} (${cpus().length} cores)`,
    bunVersion: Bun.version,
    nodeVersion,
    reactVersion: reactVer,
    methodology: {
      trials: TRIALS,
      warmupMs: WARMUP_MS,
      durationMs: DURATION_MS,
      connections: CONNECTIONS,
      cooldownMs: COOLDOWN_MS,
      scenarioCooldownMs: SCENARIO_COOLDOWN_MS,
      nodeEnv: "production",
      pageRows: 24,
      notes:
        "Identical React 19 UserDashboardPage component tree (24 rows + dynamic route param & query). Bun frameworks stream via renderToReadableStream (Hyper via @hyper/react/server renderStream/renderHtml); Node.js frameworks stream via idiomatic renderToPipeableStream.",
    },
    results,
  }

  await writeFile(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`)

  console.log("\n=== Median React 19 SSR Results ===")
  console.log(
    `${"Framework".padEnd(14)} ${"Runtime".padEnd(8)} ${"Static SSR".padStart(12)} ${"p99".padStart(8)} ${"Streaming SSR".padStart(15)} ${"p99".padStart(8)} ${"RSS".padStart(9)}`,
  )
  for (const r of results) {
    console.log(
      `${r.name.padEnd(14)} ${r.runtime.padEnd(8)} ${(r.staticSsr.rps.toLocaleString() + "/s").padStart(12)} ${(r.staticSsr.p99Ms.toFixed(2) + "ms").padStart(8)} ${(r.streamingSsr.rps.toLocaleString() + "/s").padStart(15)} ${(r.streamingSsr.p99Ms.toFixed(2) + "ms").padStart(8)} ${(r.rssMb.toFixed(1) + " MB").padStart(9)}`,
    )
  }
  console.log(`\nWrote ${OUT_PATH}`)
}

await main()
