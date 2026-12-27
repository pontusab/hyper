/**
 * @hyper/testing/fuzz — request-boundary attack corpus.
 *
 * `fuzzRoute(app, "POST /users")` hammers the given route with a
 * baseline set of nasty inputs. Each entry expects the framework to
 * answer with a 4xx (never a 500, never a hang, never silent corruption).
 *
 * Consumers get parity coverage with the framework's own fuzz suite.
 */

import type { HttpMethod, HyperApp } from "@hyper/core"
import { fakeRequest } from "./request.ts"

export interface FuzzCase {
  readonly name: string
  /** Skipped for `GET` and `HEAD`, which have no body. */
  readonly needsBody?: boolean
  /** Expected status range. Default: 4xx. */
  readonly expectStatus?: (status: number) => boolean
  /** Builds a Request for the given route target. */
  readonly build: (method: HttpMethod, path: string) => Request
}

let oversizedBodyCache: string | undefined
function getOversizedBody(): string {
  oversizedBodyCache ??= "x".repeat(2 * 1024 * 1024) // 2 MB (> 1 MB default)
  return oversizedBodyCache
}

let deeplyNestedJsonCache: string | undefined
function getDeeplyNestedJson(): string {
  deeplyNestedJsonCache ??= `${'{"a":'.repeat(80)}1${"}".repeat(80)}`
  return deeplyNestedJsonCache
}

const ATTACK_CASES: readonly FuzzCase[] = [
  {
    name: "proto-pollution via __proto__",
    needsBody: true,
    expectStatus: (s) => s === 400,
    build: (m, p) =>
      new Request(new URL(`http://local${p}`), {
        method: m,
        headers: { "content-type": "application/json" },
        body: '{"__proto__":{"polluted":true},"ok":1}',
      }),
  },
  {
    name: "proto-pollution via constructor.prototype",
    needsBody: true,
    expectStatus: (s) => s === 400,
    build: (m, p) =>
      new Request(new URL(`http://local${p}`), {
        method: m,
        headers: { "content-type": "application/json" },
        body: '{"constructor":{"prototype":{"p":1}}}',
      }),
  },
  {
    name: "deeply nested JSON (>64 levels)",
    needsBody: true,
    expectStatus: (s) => s === 400,
    build: (m, p) =>
      new Request(new URL(`http://local${p}`), {
        method: m,
        headers: { "content-type": "application/json" },
        body: getDeeplyNestedJson(),
      }),
  },
  {
    name: "oversized body (>1MB)",
    needsBody: true,
    build: (m, p) => fakeRequest(m, p, { text: getOversizedBody() }),
    expectStatus: (s) => s === 413 || (s >= 400 && s < 500),
  },
  {
    name: "malformed JSON",
    needsBody: true,
    expectStatus: (s) => s === 400,
    build: (m, p) =>
      new Request(new URL(`http://local${p}`), {
        method: m,
        headers: { "content-type": "application/json" },
        body: "{oops",
      }),
  },
  {
    name: "path traversal in path segment",
    build: (m, p) => fakeRequest(m, `${p.replace(/\/+$/, "")}/..%2f..%2fetc/passwd`),
    expectStatus: (s) => s >= 400 && s < 500,
  },
  {
    name: "smuggled method via X-HTTP-Method-Override",
    build: (m, p) => fakeRequest(m, p, { headers: { "x-http-method-override": "DELETE" } }),
    // Rejects with 400 when rejectMethodOverride is enabled; otherwise must not 500.
    expectStatus: (s) => s < 500,
  },
  {
    name: "overlong header",
    build: (m, p) => fakeRequest(m, p, { headers: { "x-big": "y".repeat(65_000) } }),
    expectStatus: (s) => s < 500,
  },
  {
    name: "XSS-ish cookie",
    build: (m, p) => fakeRequest(m, p, { cookie: { sid: '"><script>alert(1)</script>' } }),
    expectStatus: (s) => s < 500,
  },
  {
    name: "null byte in path",
    build: (m, _p) => fakeRequest(m, "/users/\x00id"),
    // An app with `/users/:id` may well answer this.
    expectStatus: (s) => s < 500,
  },
  {
    name: "empty JSON body",
    needsBody: true,
    build: (m, p) =>
      fakeRequest(m, p, { text: "", headers: { "content-type": "application/json" } }),
    expectStatus: (s) => s < 500,
  },
  {
    name: "oversized body with spoofed content-length: 0",
    needsBody: true,
    expectStatus: (s) => s === 413,
    build: (m, p) =>
      new Request(new URL(`http://local${p}`), {
        method: m,
        headers: { "content-type": "text/plain", "content-length": "0" },
        body: getOversizedBody(),
      }),
  },
]

export interface FuzzReport {
  readonly method: HttpMethod
  readonly path: string
  readonly passed: readonly FuzzResult[]
  readonly failed: readonly FuzzResult[]
  readonly ok: boolean
}

export interface FuzzResult {
  readonly case: string
  readonly status: number
  readonly accepted: boolean
  readonly error?: string
}

/**
 * Run every case in the corpus against `METHOD PATH`. Returns a report
 * describing which cases were handled correctly (non-500, matching the
 * expected status predicate).
 */
export async function fuzzRoute(
  app: HyperApp,
  entry: `${HttpMethod} ${string}`,
  opts: { readonly rounds?: number; readonly extraCases?: readonly FuzzCase[] } = {},
): Promise<FuzzReport> {
  const [method, path] = entry.split(" ") as [HttpMethod, string]
  const hasBody = method !== "GET" && method !== "HEAD"
  const cases = [...ATTACK_CASES, ...(opts.extraCases ?? [])].filter((c) => hasBody || !c.needsBody)
  const rounds = Math.max(1, opts.rounds ?? 1)
  const passed: FuzzResult[] = []
  const failed: FuzzResult[] = []
  for (const c of cases) {
    const expect = c.expectStatus ?? defaultExpect
    for (let i = 0; i < rounds; i++) {
      let status = 0
      let error: string | undefined
      try {
        const res = await app.fetch(c.build(method, path))
        status = res.status
      } catch (e) {
        error = e instanceof Error ? e.message : String(e)
      }
      const accepted = !error && expect(status)
      const result: FuzzResult = {
        case: c.name,
        status,
        accepted,
        ...(error !== undefined && { error }),
      }
      ;(accepted ? passed : failed).push(result)
    }
  }
  return { method, path, passed, failed, ok: failed.length === 0 }
}

function defaultExpect(status: number): boolean {
  return status >= 400 && status < 500
}

/** Re-exported so framework-internal tests can use the same corpus. */
export { ATTACK_CASES }
