/**
 * Static implementation-layer performance rules for `hyper optimize`.
 *
 * Scans the user's own TypeScript source files and `package.json` (never Hyper's
 * copied components under `config.baseDir` or test files) to catch high-magnitude
 * implementation bottlenecks with exact `file:line` locations.
 */

import { readFile, readdir, stat } from "node:fs/promises"
import { dirname, extname, relative, resolve } from "node:path"
import { readConfig, readLock } from "../config/index.ts"
import { type HandlerScope, extractHandlerScopes, maskSource, offsetToLine } from "./scanner.ts"
import type { PerfFinding, SourceLocation } from "./types.ts"

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  ".next",
  ".turbo",
  "coverage",
  "test",
  "tests",
  "__tests__",
  "bench",
  "benchmarks",
])

const SCAN_EXTS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs"])
const MAX_FILES = 250
const MAX_FILE_BYTES = 512 * 1024

interface BunNativeReplacement {
  readonly pkg: string
  readonly replacement: string
  readonly why: string
  readonly before: string
  readonly after: string
}

const BUN_NATIVE_DEPS: readonly BunNativeReplacement[] = [
  {
    pkg: "bcrypt",
    replacement: "`Bun.password.hash()` / `Bun.password.verify()`",
    why: "`bcrypt` pulls in native N-API bindings and sync wrappers; Bun ships Argon2id and bcrypt natively in Zig.",
    before: 'import bcrypt from "bcrypt"\nconst ok = await bcrypt.compare(pw, hash)',
    after: "const ok = await Bun.password.verify(pw, hash)",
  },
  {
    pkg: "bcryptjs",
    replacement: "`Bun.password.hash()` / `Bun.password.verify()`",
    why: "`bcryptjs` is pure JS (~10x slower and blocks the event loop longer than Bun's native Zig password hashing).",
    before: 'import bcrypt from "bcryptjs"\nconst hash = await bcrypt.hash(pw, 10)',
    after: 'const hash = await Bun.password.hash(pw, { algorithm: "argon2id" })',
  },
  {
    pkg: "argon2",
    replacement: "`Bun.password.hash()` / `Bun.password.verify()`",
    why: "Bun includes native Argon2id in `Bun.password` with zero external dependencies or native addon overhead.",
    before: 'import argon2 from "argon2"\nconst hash = await argon2.hash(pw)',
    after: 'const hash = await Bun.password.hash(pw, { algorithm: "argon2id" })',
  },
  {
    pkg: "pako",
    replacement: "`Bun.gzipSync()` / `Bun.zstdCompressSync()` or `@hyper/compress`",
    why: "`pako` runs zlib in JS; Bun's native Zig zstd/gzip codecs are 5x–20x faster with lower GC pressure.",
    before: 'import pako from "pako"\nconst gz = pako.gzip(data)',
    after: "const gz = Bun.gzipSync(data)",
  },
  {
    pkg: "cookie",
    replacement: "`cookies()` from handler context (`Bun.CookieMap`)",
    why: "Hyper's `cookies()` exposes Bun's native Zig `CookieMap` directly with zero userland parsing.",
    before: 'import { parse } from "cookie"\nconst c = parse(req.headers.get("cookie") ?? "")',
    after: 'const session = cookies().get("session")',
  },
  {
    pkg: "node-fetch",
    replacement: "Bun's built-in `fetch()`",
    why: "Bun's native `fetch()` uses an optimized HTTP keep-alive connection pool in Zig.",
    before: 'import fetch from "node-fetch"\nconst res = await fetch(url)',
    after: "const res = await fetch(url)",
  },
  {
    pkg: "axios",
    replacement: "Bun's built-in `fetch()`",
    why: "`axios` adds bundle size and Node adapter overhead compared to Bun's native Zig `fetch()`.",
    before: 'import axios from "axios"\nconst { data } = await axios.get(url)',
    after: "const data = await fetch(url).then((r) => r.json())",
  },
  {
    pkg: "uuid",
    replacement: "`crypto.randomUUID()` or `Bun.randomUUIDv7()`",
    why: "Bun provides native CSPRNG UUIDv4 (`crypto.randomUUID()`) and sortable UUIDv7 (`Bun.randomUUIDv7()`) with zero deps.",
    before: 'import { v4 as uuid } from "uuid"\nconst id = uuid()',
    after: "const id = Bun.randomUUIDv7()",
  },
  {
    pkg: "md5",
    replacement:
      "`xxh3()` from `@hyper/core` or `Bun.hash.xxHash3()` (non-crypto) / `Bun.CryptoHasher`",
    why: "JS `md5` is orders of magnitude slower than Bun's native `Bun.hash.xxHash3()` for cache keys and ETags.",
    before: 'import md5 from "md5"\nconst tag = md5(payload)',
    after: 'import { xxh3 } from "@hyper/core"\nconst tag = xxh3(payload)',
  },
  {
    pkg: "object-hash",
    replacement: "`xxh3(JSON.stringify(obj))` from `@hyper/core`",
    why: "`object-hash` walks objects recursively in JS; `xxh3()` hashes strings in native SIMD code.",
    before: 'import hash from "object-hash"\nconst key = hash(payload)',
    after: 'import { xxh3 } from "@hyper/core"\nconst key = xxh3(JSON.stringify(payload))',
  },
]

const SYNC_BLOCKING_RE =
  /\b(readFileSync|writeFileSync|appendFileSync|readdirSync|statSync|pbkdf2Sync|scryptSync|execSync|spawnSync|execFileSync|hashSync|compareSync)\s*\(/g

const HOIST_CTOR_RE =
  /\bnew\s+(RegExp|Intl\.[A-Za-z0-9_]+|TextEncoder|TextDecoder)\s*\(|\b([vz])\.(object|strictObject|array|union|pipe)\s*\(/g

const READFILE_RE = /\b(?:promises\.)?readFile\s*\(/g
const MANUAL_BODY_RE = /\bawait\s+(?:[A-Za-z_$][\w$]*\.)?req\.(json|text)\s*\(/g
const NEW_URL_RE = /\bnew\s+URL\s*\(\s*(?:[A-Za-z_$][\w$]*\.)?req\.url\b/g
const DEFER_SIDE_EFFECT_RE =
  /(?:^|[;\n])\s*await\s+([\w$.]*?(?:sendEmail|sendMail|posthog\.capture|trackEvent|analytics\.track|sendWebhook|notifyWebhook|writeAuditLog|recordAudit))\s*\(/g

const MUTATING_CALL_RE =
  /\b(insert|update|delete|remove|create|save|upsert|commit|begin|rollback|write|set|put|post|patch|send|charge|transfer)\b/i

export interface SourceScanResult {
  readonly findings: readonly PerfFinding[]
  readonly routeLocations: ReadonlyMap<string, SourceLocation>
  readonly scannedFiles: number
}

function normalizePosix(p: string): string {
  return p.replace(/\\/g, "/")
}

function isTestOrDeclFile(name: string): boolean {
  return (
    name.endsWith(".d.ts") ||
    name.includes(".test.") ||
    name.includes(".spec.") ||
    name.includes(".bench.")
  )
}

async function collectSourceFiles(
  cwd: string,
  entryAbs: string,
  baseDirAbs: string,
): Promise<string[]> {
  const roots = new Set<string>()
  const entryDir = dirname(entryAbs)
  const srcDir = resolve(cwd, "src")
  try {
    const st = await stat(srcDir)
    if (st.isDirectory()) roots.add(srcDir)
  } catch {
    // no src/ dir
  }
  roots.add(entryDir)

  const out: string[] = []
  const seen = new Set<string>()

  const walk = async (dir: string): Promise<void> => {
    if (out.length >= MAX_FILES) return
    const normDir = resolve(dir)
    if (normDir === baseDirAbs || normDir.startsWith(`${baseDirAbs}/`)) return

    let entries
    try {
      entries = await readdir(normDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (out.length >= MAX_FILES) return
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || ent.name.startsWith(".")) continue
        await walk(resolve(normDir, ent.name))
        continue
      }
      if (!ent.isFile()) continue
      if (isTestOrDeclFile(ent.name)) continue
      if (!SCAN_EXTS.has(extname(ent.name))) continue
      const full = resolve(normDir, ent.name)
      if (seen.has(full)) continue
      seen.add(full)
      out.push(full)
    }
  }

  for (const r of roots) await walk(r)
  return out
}

function findMatchingBrace(s: string, openIdx: number): number {
  let depth = 0
  for (let i = openIdx; i < s.length; i++) {
    const ch = s[i]
    if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function findLoopAwaits(scope: HandlerScope, raw: string): Array<{ readonly line: number }> {
  const hits: Array<{ readonly line: number }> = []
  const body = scope.bodyClean
  const loopRe = /\b(for|while)\s*(\()/g
  let m: RegExpExecArray | null

  while ((m = loopRe.exec(body)) !== null) {
    // Skip `for await (...)` (streaming async iterators are intentional).
    const afterKeyword = body.slice(m.index + m[1]!.length, m.index + m[0].length)
    if (/\bawait\b/.test(afterKeyword)) continue
    // Also check `for await (` where `await` sits between `for` and `(`.
    const prefixCheck = body.slice(m.index, m.index + 16)
    if (/^for\s+await\b/.test(prefixCheck)) continue

    const openParen = m.index + m[0].length - 1
    let depth = 0
    let closeParen = -1
    for (let i = openParen; i < body.length; i++) {
      if (body[i] === "(") depth++
      else if (body[i] === ")") {
        depth--
        if (depth === 0) {
          closeParen = i
          break
        }
      }
    }
    if (closeParen === -1) continue

    // Find loop block `{ ... }`
    let j = closeParen + 1
    while (j < body.length && /\s/.test(body[j]!)) j++
    if (body[j] !== "{") continue
    const closeBrace = findMatchingBrace(body, j)
    if (closeBrace === -1) continue

    const loopBody = body.slice(j, closeBrace)
    const awaitMatch = /\bawait\b/.exec(loopBody)
    if (awaitMatch) {
      hits.push({ line: offsetToLine(raw, scope.startOffset + j + awaitMatch.index) })
      loopRe.lastIndex = closeBrace + 1
    }
  }
  return hits
}

function extractBoundIdentifiers(lhs: string): readonly string[] {
  const trimmed = lhs.trim()
  if (/^[$A-Z_a-z][$0-9A-Z_a-z]*$/.test(trimmed)) return [trimmed]
  const idents: string[] = []
  for (const m of trimmed.matchAll(/\b([$A-Z_a-z][$0-9A-Z_a-z]*)\b/g)) {
    idents.push(m[1]!)
  }
  return idents
}

function findSequentialAwaits(
  scope: HandlerScope,
  raw: string,
): Array<{ readonly line: number; readonly firstVar: string; readonly secondVar: string }> {
  const hits: Array<{
    readonly line: number
    readonly firstVar: string
    readonly secondVar: string
  }> = []
  const body = scope.bodyClean
  const seqRe =
    /(?:^|[;\n])\s*const\s+([A-Za-z_$][\w$]*|\{[^}]+\}|\[[^\]]+\])\s*=\s*await\s+([^\n;]+?)(?:;|\n)\s*const\s+([A-Za-z_$][\w$]*|\{[^}]+\}|\[[^\]]+\])\s*=\s*await\s+([^\n;]+)/g
  let m: RegExpExecArray | null
  while ((m = seqRe.exec(body)) !== null) {
    const lhs1 = m[1]!
    const expr1 = m[2]!
    const lhs2 = m[3]!
    const expr2 = m[4]!

    // Skip likely mutating calls where sequential order matters.
    if (MUTATING_CALL_RE.test(expr1) || MUTATING_CALL_RE.test(expr2)) continue

    // Ensure expr2 does not reference any identifier bound by lhs1.
    const bound = extractBoundIdentifiers(lhs1)
    if (bound.some((id) => new RegExp(`\\b${id}\\b`).test(expr2))) continue

    // Make sure expressions look like complete single-line calls (balanced parens).
    const openCount = (expr1.match(/\(/g)?.length ?? 0) - (expr1.match(/\)/g)?.length ?? 0)
    if (openCount !== 0) continue

    hits.push({
      line: offsetToLine(raw, scope.startOffset + m.index),
      firstVar: lhs1.trim(),
      secondVar: lhs2.trim(),
    })
  }
  return hits
}

function scanHandlerScope(
  scope: HandlerScope,
  raw: string,
  fileHasFsImport: boolean,
  out: PerfFinding[],
): void {
  const routeLabel =
    scope.pathLiteral !== undefined && scope.verb !== "HANDLE"
      ? `${scope.verb} ${scope.pathLiteral}`
      : undefined
  const body = scope.bodyClean
  const bodyRaw = scope.bodyRaw

  // 1. Synchronous event-loop-blocking calls inside handlers
  SYNC_BLOCKING_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = SYNC_BLOCKING_RE.exec(body)) !== null) {
    const fnName = m[1]!
    const line = offsetToLine(raw, scope.startOffset + m.index)
    const isFile = /File|Dir|stat/i.test(fnName)
    const isCrypto = /pbkdf2|scrypt|hashSync|compareSync/i.test(fnName)
    out.push({
      id: "perf-sync-blocking-io",
      impact: "high",
      safety: "safe",
      scope: "code",
      title: `Synchronous \`${fnName}()\` blocks the Bun event loop inside a route handler`,
      ...(routeLabel !== undefined && { route: routeLabel }),
      location: { file: scope.file, line },
      estimatedGain: "Prevents 1ms–200ms event-loop stalls across all concurrent requests",
      why: `\`${fnName}()\` executes synchronously on the main JS thread, freezing every other in-flight HTTP request until it completes.`,
      fix: isFile
        ? "Use `file()` / `Bun.file()` for zero-copy streaming or async `Bun.file(p).text()` / `fs/promises`."
        : isCrypto
          ? "Use `await Bun.password.hash()` / `await Bun.password.verify()` or async Web Crypto (`crypto.subtle`)."
          : "Use async `Bun.spawn()` or `node:fs/promises` so the event loop keeps serving requests.",
      before: isFile
        ? `const data = ${fnName}(path, "utf8")`
        : isCrypto
          ? `const ok = ${fnName}(password, hash)`
          : `const res = ${fnName}(cmd)`,
      after: isFile
        ? "return file(path) // or: const data = await Bun.file(path).text()"
        : isCrypto
          ? "const ok = await Bun.password.verify(password, hash)"
          : "const proc = Bun.spawn(cmd); const res = await new Response(proc.stdout).text()",
      verify: "hyper optimize --json",
    })
    break // One finding per handler is enough to direct attention cleanly
  }

  // 2. `await` inside `for`/`while` loops (N+1 sequential waterfall)
  for (const hit of findLoopAwaits(scope, raw)) {
    out.push({
      id: "perf-await-in-loop",
      impact: "high",
      safety: "safe",
      scope: "code",
      title: "Sequential `await` inside a loop causes an N+1 latency waterfall",
      ...(routeLabel !== undefined && { route: routeLabel }),
      location: { file: scope.file, line: hit.line },
      estimatedGain: "2x–50x faster handler latency on multi-item requests",
      why: "Awaiting each iteration sequentially multiplies round-trip I/O latency by N instead of overlapping requests or batching into a single query.",
      fix: "Batch into a single DB query (`WHERE id IN (...)`) or run independent operations concurrently with `await Promise.all(items.map(...))`.",
      before: "for (const id of ids) {\n  results.push(await fetchItem(id))\n}",
      after: "const results = await Promise.all(ids.map((id) => fetchItem(id)))",
      verify: "hyper optimize --bench --json",
    })
    break
  }

  // 3. Consecutive independent `await` statements -> `Promise.all`
  for (const hit of findSequentialAwaits(scope, raw)) {
    out.push({
      id: "perf-sequential-await",
      impact: "medium",
      safety: "safe",
      scope: "code",
      title: `Independent sequential \`await\`s (\`${hit.firstVar}\`, \`${hit.secondVar}\`) can overlap with \`Promise.all\``,
      ...(routeLabel !== undefined && { route: routeLabel }),
      location: { file: scope.file, line: hit.line },
      estimatedGain: "Cuts combined I/O wait from `t1 + t2` down to `max(t1, t2)`",
      why: `\`${hit.secondVar}\` does not depend on \`${hit.firstVar}\`, so awaiting them one after the other doubles network/DB round-trip latency.`,
      fix: "Overlap independent reads with `Promise.all([...])`.",
      before: `const ${hit.firstVar} = await first()\nconst ${hit.secondVar} = await second()`,
      after: `const [${hit.firstVar}, ${hit.secondVar}] = await Promise.all([first(), second()])`,
      verify: "hyper optimize --bench --json",
    })
    break
  }

  // 4. Hoistable per-request allocations (`new RegExp`, `new Intl.*`, `TextEncoder`, schema builders)
  HOIST_CTOR_RE.lastIndex = 0
  while ((m = HOIST_CTOR_RE.exec(body)) !== null) {
    const ctor = m[1]
    const schemaLib = m[2]
    const schemaMethod = m[3]
    // For `new RegExp(...)`, only flag when the first argument is a static string literal.
    if (ctor === "RegExp") {
      const argPreview = bodyRaw
        .slice(m.index + m[0].length, m.index + m[0].length + 40)
        .trimStart()
      if (
        !argPreview.startsWith('"') &&
        !argPreview.startsWith("'") &&
        !argPreview.startsWith("`")
      ) {
        continue
      }
      if (argPreview.startsWith("`") && argPreview.includes("${")) continue
    }
    const label = ctor ? `new ${ctor}(...)` : `${schemaLib}.${schemaMethod}(...)`
    const line = offsetToLine(raw, scope.startOffset + m.index)
    out.push({
      id: "perf-hoist-in-handler",
      impact: "high",
      safety: "safe",
      scope: "code",
      title: `\`${label}\` is constructed inside a route handler on every request`,
      ...(routeLabel !== undefined && { route: routeLabel }),
      location: { file: scope.file, line },
      estimatedGain:
        "Eliminates repeated regex/schema/formatter compilation & GC churn per request",
      why: `Constructing \`${label}\` inside the handler recompiles it on every HTTP request instead of once at module load.`,
      fix: `Hoist \`${label}\` to a module-level \`const\` (or attach shared clients via \`.decorate()\`).`,
      before: `.get("/items", ({ query }) => {\n  const x = ${label}\n  ...\n})`,
      after: `const CACHED = ${label}\napp.get("/items", ({ query }) => {\n  ...\n})`,
      verify: "hyper optimize --bench --json",
    })
    break
  }

  // 5. `fs.readFile` inside handler -> zero-copy `file()` / `Bun.file()`
  if (fileHasFsImport) {
    READFILE_RE.lastIndex = 0
    const rf = READFILE_RE.exec(body)
    if (rf) {
      const line = offsetToLine(raw, scope.startOffset + rf.index)
      out.push({
        id: "perf-readfile-response",
        impact: "high",
        safety: "safe",
        scope: "code",
        title: "`readFile()` buffers file contents into JS memory inside a route handler",
        ...(routeLabel !== undefined && { route: routeLabel }),
        location: { file: scope.file, line },
        estimatedGain:
          "Zero-copy OS `sendfile()` + automatic `Content-Type`, `ETag`, and `Range` support",
        why: "Reading files via `node:fs` copies the entire file into the JS heap before writing it to the HTTP socket.",
        fix: "Return `file(path)` from `@hyper/core` (or `new Response(Bun.file(path))`) for zero-copy streaming.",
        before: 'const buf = await readFile("./public/report.pdf")\nreturn new Response(buf)',
        after: 'import { file } from "@hyper/core"\nreturn file("./public/report.pdf")',
        verify: "hyper optimize --json",
      })
    }
  }

  // 6. Manual `await req.json()` / `await req.text()` inside body-bearing handler
  if (scope.verb === "POST" || scope.verb === "PUT" || scope.verb === "PATCH") {
    MANUAL_BODY_RE.lastIndex = 0
    const mb = MANUAL_BODY_RE.exec(body)
    if (mb) {
      const line = offsetToLine(raw, scope.startOffset + mb.index)
      out.push({
        id: "perf-manual-body-parse",
        impact: "medium",
        safety: "safe",
        scope: "code",
        title: `Manual \`await req.${mb[1]}()\` bypasses Hyper's single-Promise \`body\` fast path`,
        ...(routeLabel !== undefined && { route: routeLabel }),
        location: { file: scope.file, line },
        estimatedGain: "Enables `compileJsonPost` native fast path + size/depth/proto guards",
        why: "Hyper already parses and guards JSON/text/form bodies on `POST`/`PUT`/`PATCH` routes and unlocks the zero-`RequestContext` `compilePureJsonPost` path when using `{ body }`.",
        fix: "Destructure `{ body }` from the handler context (and attach a Standard Schema `body` option for typed validation).",
        before: `.post("/users", async ({ req }) => {\n  const data = await req.json()\n  return ok(data)\n})`,
        after: `.post("/users", { body: UserSchema }, ({ body }) => ok(body))`,
        verify: "hyper optimize --json",
      })
    }
  }

  // 7. `new URL(req.url)` inside handler
  NEW_URL_RE.lastIndex = 0
  const nu = NEW_URL_RE.exec(body)
  if (nu) {
    const line = offsetToLine(raw, scope.startOffset + nu.index)
    out.push({
      id: "perf-url-allocation",
      impact: "medium",
      safety: "safe",
      scope: "code",
      title: "`new URL(req.url)` allocates a full WHATWG `URL` object inside a route handler",
      ...(routeLabel !== undefined && { route: routeLabel }),
      location: { file: scope.file, line },
      estimatedGain: "Avoids WHATWG URL parser allocation on every request",
      why: "Hyper parses query parameters via a zero-URL scanner (`parseQueryFromRawUrl`) and exposes `requestPathname(req)` without allocating a `URL` instance.",
      fix: "Use `{ query }` / `{ params }` from the handler context or `requestPathname(req)` from `@hyper/core`.",
      before: 'const q = new URL(req.url).searchParams.get("q")',
      after: "({ query }) => { const q = query.q } // or: requestPathname(req)",
      verify: "hyper optimize --json",
    })
  }

  // 8. Awaited fire-and-forget side effect right before `return` -> `defer()`
  DEFER_SIDE_EFFECT_RE.lastIndex = 0
  const df = DEFER_SIDE_EFFECT_RE.exec(body)
  if (df) {
    const afterCall = body.slice(df.index + df[0].length)
    if (/\breturn\b/.test(afterCall)) {
      const line = offsetToLine(raw, scope.startOffset + df.index)
      out.push({
        id: "perf-defer-candidate",
        impact: "low",
        safety: "tradeoff",
        scope: "code",
        title: `\`await ${df[1]}(...)\` delays the HTTP response for a post-response side effect`,
        ...(routeLabel !== undefined && { route: routeLabel }),
        location: { file: scope.file, line },
        estimatedGain: "Removes external analytics/email/webhook latency from client p95",
        why: "Awaiting non-critical side effects before `return` forces the client to wait for upstream calls that don't affect the response payload.",
        fix: "Move non-critical post-response work into `defer(() => ...)` so Hyper sends the response immediately and still drains tasks gracefully on shutdown.",
        before: `await ${df[1]}(event)\nreturn ok(result)`,
        after: `defer(() => ${df[1]}(event))\nreturn ok(result)`,
        verify: "hyper optimize --bench --json",
      })
    }
  }
}

async function scanPackageAndBuild(cwd: string, out: PerfFinding[]): Promise<void> {
  const pkgPath = resolve(cwd, "package.json")
  let pkg: {
    readonly dependencies?: Record<string, string>
    readonly scripts?: Record<string, string>
  }
  try {
    pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
      readonly dependencies?: Record<string, string>
      readonly scripts?: Record<string, string>
    }
  } catch {
    return
  }

  const deps = pkg.dependencies ?? {}
  for (const rep of BUN_NATIVE_DEPS) {
    if (Object.hasOwn(deps, rep.pkg)) {
      out.push({
        id: "perf-bun-native-dep",
        impact: "medium",
        safety: "safe",
        scope: "deps",
        title: `\`${rep.pkg}\` in \`package.json\` can be replaced with ${rep.replacement}`,
        location: { file: "package.json", line: 1 },
        estimatedGain: "Smaller bundle + native Zig/C++ speed with 0 external runtime deps",
        why: rep.why,
        fix: `Replace \`${rep.pkg}\` with ${rep.replacement} and remove it from \`package.json\`.`,
        before: rep.before,
        after: rep.after,
        verify: "bun remove " + rep.pkg + " && hyper optimize --json",
      })
    }
  }

  // Build & deploy checks
  const scripts = pkg.scripts ?? {}
  const buildScript = scripts.build ?? ""
  if (buildScript && !buildScript.includes("hyper build") && !buildScript.includes("bun compile")) {
    out.push({
      id: "perf-build-aot",
      impact: "low",
      safety: "safe",
      scope: "build",
      title: "`package.json` `build` script does not use `hyper build` AOT compilation",
      location: { file: "package.json", line: 1 },
      estimatedGain:
        "Faster cold starts, lower RSS (`--trim` / `--smol`), and Bun AOT optimizations",
      why: "`hyper build` compiles a trimmed native Bun AOT binary (`bun compile --production --trim`) and supports profile-guided layout via `--aot-record-order` / `--aot-order`.",
      fix: 'Point `"build"` to `"hyper build src/app.ts"` (add `--smol` for memory-constrained containers).',
      before: `"build": "${buildScript}"`,
      after: '"build": "hyper build src/app.ts"',
      verify: "hyper build --json",
      docsUrl: "https://hyperjs.ai/docs/cli",
    })
  }

  const lock = await readLock(cwd)
  if (Object.hasOwn(lock.components, "static")) {
    const allScripts = Object.values(scripts).join(" ")
    if (!allScripts.includes("hyper compress")) {
      out.push({
        id: "perf-static-precompress",
        impact: "low",
        safety: "safe",
        scope: "build",
        title: "`@hyper/static` is installed without a `hyper compress` precompression step",
        location: { file: "package.json", line: 1 },
        estimatedGain:
          "Eliminates on-the-fly CPU compression by serving prebuilt `.zst`/`.br`/`.gz` files directly",
        why: "`@hyper/static` automatically serves precompressed `.zst`/`.br`/`.gz` sidecar files when present, avoiding per-request compression work.",
        fix: "Run `hyper compress public` during your build pipeline.",
        before: '"build": "hyper build src/app.ts"',
        after: '"build": "hyper compress public && hyper build src/app.ts"',
        verify: "hyper compress public --json",
        docsUrl: "https://hyperjs.ai/docs/packages/static",
      })
    }
  }
}

export async function scanProjectSource(cwd: string, entryAbs: string): Promise<SourceScanResult> {
  const config = await readConfig(cwd)
  const baseDirAbs = resolve(cwd, config.baseDir)
  const files = await collectSourceFiles(cwd, entryAbs, baseDirAbs)

  const findings: PerfFinding[] = []
  const routeLocations = new Map<string, SourceLocation>()
  let scannedFiles = 0

  for (const abs of files) {
    let st
    try {
      st = await stat(abs)
    } catch {
      continue
    }
    if (st.size > MAX_FILE_BYTES) continue

    let raw: string
    try {
      raw = await readFile(abs, "utf8")
    } catch {
      continue
    }
    scannedFiles++

    const rel = normalizePosix(relative(cwd, abs) || abs)
    const clean = maskSource(raw)
    const scopes = extractHandlerScopes(rel, raw, clean)
    const fileHasFsImport = /\bfrom\s+["'](?:node:)?fs(?:\/promises)?["']/.test(raw)

    for (const scope of scopes) {
      if (scope.pathLiteral !== undefined && scope.verb !== "HANDLE") {
        const key = `${scope.verb} ${scope.pathLiteral}`
        if (!routeLocations.has(key)) {
          routeLocations.set(key, { file: scope.file, line: scope.startLine })
        }
      }
      scanHandlerScope(scope, raw, fileHasFsImport, findings)
    }
  }

  await scanPackageAndBuild(cwd, findings)

  return { findings, routeLocations, scannedFiles }
}
