/**
 * Dev MCP tool implementations.
 *
 * Tools expose localhost-only introspection + replay helpers. Internal
 * routes (meta.internal) are never surfaced here.
 */

import { type HttpMethod, type HyperApp, HyperError, type Route, invoke } from "@hyper/core"
import {
  PERF_SECURITY_GUARDRAILS,
  analyzeAppFindings,
  inspectPerformance,
} from "@hyper/core/inspect"
import type { DevRecorder, RecordedRequest } from "./recorder.ts"

export interface DevTool {
  readonly name: string
  readonly description: string
  readonly input: Record<string, unknown>
  readonly call: (args: Record<string, unknown>) => Promise<unknown> | unknown
}

const ALLOWED_METHODS: ReadonlySet<string> = new Set<HttpMethod>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
])

const MAX_MASK_DEPTH = 64

function badParams(message: string): HyperError {
  return new HyperError({ status: 400, code: "invalid_params", message })
}

function requireMethod(raw: unknown): HttpMethod {
  if (typeof raw !== "string") throw badParams("`method` must be a string.")
  const upper = raw.toUpperCase()
  if (!ALLOWED_METHODS.has(upper)) {
    throw badParams(`Unsupported HTTP method "${raw}".`)
  }
  return upper as HttpMethod
}

function requireString(raw: unknown, field: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw badParams(`\`${field}\` must be a non-empty string.`)
  }
  return raw
}

function optionalLimit(raw: unknown, fallback = 50): number {
  if (raw === undefined) return fallback
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw badParams("`limit` must be a finite number.")
  }
  return raw
}

function optionalStringRecord(raw: unknown, field: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw badParams(`\`${field}\` must be an object.`)
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") {
      throw badParams(`\`${field}.${k}\` must be a string.`)
    }
    out[k] = v
  }
  return out
}

function optionalRecord(raw: unknown, field: string): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw badParams(`\`${field}\` must be an object.`)
  }
  return raw as Record<string, unknown>
}

function resolveTargetPathname(rawPath: string, params?: Record<string, string>): string {
  const prefixed = rawPath.startsWith("/") ? rawPath : `/${rawPath}`
  const substituted = params
    ? prefixed.replace(/:([A-Za-z0-9_]+)/g, (full, k: string) => {
        const v = params[k]
        return v !== undefined ? encodeURIComponent(v) : full
      })
    : prefixed
  try {
    return new URL(`http://local${substituted}`).pathname
  } catch {
    throw badParams("Invalid route `path`.")
  }
}

function segmentMatchesPattern(patternSeg: string, targetSeg: string): boolean {
  if (patternSeg === targetSeg) return true
  if (patternSeg.startsWith(":")) return targetSeg.length > 0
  if (!patternSeg.includes(":")) return false
  // Match mixed intra-segment patterns (e.g. `export-:id.csv`) like `@hyper/core`'s Router.
  let source = "^"
  let hasParam = false
  for (const m of patternSeg.matchAll(/:([A-Za-z_]\w*)|[^:]+/g)) {
    if (m[1] !== undefined) {
      hasParam = true
      source += "([^/]+)"
    } else {
      source += m[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    }
  }
  return hasParam && new RegExp(`${source}$`).test(targetSeg)
}

function routePatternMatches(pattern: string, pathname: string): boolean {
  const normPattern = pattern.startsWith("/") ? pattern : `/${pattern}`
  if (normPattern === pathname) return true
  const pSegs = normPattern.replace(/\/+$/, "").split("/")
  const tSegs = pathname.replace(/\/+$/, "").split("/")
  for (let i = 0; i < pSegs.length; i++) {
    const p = pSegs[i]!
    if (p === "*" || p.startsWith("*")) return true
    if (i >= tSegs.length) return false
    if (!segmentMatchesPattern(p, tSegs[i]!)) return false
  }
  return pSegs.length === tSegs.length
}

function assertAllowedTarget(
  app: HyperApp,
  method: HttpMethod,
  rawPath: string,
  params: Record<string, string> | undefined,
  basePath: string,
): void {
  const resolvedPathname = resolveTargetPathname(rawPath, params)
  const rawPathname = resolveTargetPathname(rawPath)
  const normalizedBase = basePath.replace(/\/+$/, "") || "/"
  const normalizedResolved = resolvedPathname.replace(/\/+$/, "") || "/"
  if (
    normalizedResolved === normalizedBase ||
    normalizedResolved.startsWith(`${normalizedBase}/`)
  ) {
    throw new HyperError({
      status: 403,
      code: "forbidden_route",
      message: "Refusing to invoke dev-mcp endpoint.",
    })
  }
  for (const r of app.routeList) {
    if (!r.meta.internal) continue
    if (r.method !== method && !(method === "HEAD" && r.method === "GET")) continue
    if (
      r.path === rawPathname ||
      routePatternMatches(r.path, resolvedPathname) ||
      routePatternMatches(r.path, rawPathname)
    ) {
      throw new HyperError({
        status: 403,
        code: "forbidden_route",
        message: "Refusing to invoke internal route.",
      })
    }
  }
}

export function buildTools(
  app: HyperApp,
  rec: DevRecorder,
  opts?: { readonly basePath?: string },
): readonly DevTool[] {
  const basePath = opts?.basePath ?? "/.hyper/mcp"
  return [
    {
      name: "list_routes",
      description: "List every non-internal route in the running app.",
      input: { type: "object", additionalProperties: false },
      call: () =>
        publicRoutes(app).map((r) => ({
          method: r.method,
          path: r.path,
          name: r.meta.name,
          tags: r.meta.tags ?? [],
          deprecated: !!r.meta.deprecated,
          mcp: !!r.meta.mcp,
        })),
    },
    {
      name: "get_route",
      description: "Fetch detailed metadata (params, query, body, examples) for a route.",
      input: {
        type: "object",
        properties: {
          method: { type: "string" },
          path: { type: "string" },
        },
        required: ["method", "path"],
      },
      call: (args) => {
        const method = requireMethod(args.method)
        const path = requireString(args.path, "path")
        const r = publicRoutes(app).find((x) => x.method === method && x.path === path)
        if (!r) return { error: "route_not_found" }
        return {
          method: r.method,
          path: r.path,
          meta: r.meta,
          hasParams: !!r.params,
          hasQuery: !!r.query,
          hasBody: !!r.body,
          hasHeaders: !!r.headers,
          throws: r.throws ? Object.keys(r.throws).map(Number) : [],
          errors: r.errors ? Object.keys(r.errors) : [],
        }
      },
    },
    {
      name: "recent_requests",
      description: "Return the last N handled HTTP requests (default 50).",
      input: {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: 200 } },
      },
      call: (args) => rec.requests(optionalLimit(args.limit, 50)).map(maskRequest),
    },
    {
      name: "recent_errors",
      description: "Return the last N errors captured while handling requests.",
      input: {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: 200 } },
      },
      call: (args) => rec.errors(optionalLimit(args.limit, 50)),
    },
    {
      name: "invoke_route",
      description:
        "Invoke a route in-process (no network). Same path as HTTP — runs middleware, validators, handler.",
      input: {
        type: "object",
        properties: {
          method: { type: "string" },
          path: { type: "string" },
          params: { type: "object", additionalProperties: true },
          query: { type: "object", additionalProperties: true },
          body: {},
          headers: { type: "object", additionalProperties: { type: "string" } },
        },
        required: ["method", "path"],
      },
      call: async (args) => {
        const method = requireMethod(args.method)
        const path = requireString(args.path, "path")
        const params = optionalStringRecord(args.params, "params")
        const query = optionalRecord(args.query, "query")
        const headers = optionalStringRecord(args.headers, "headers")
        const body = args.body
        assertAllowedTarget(app, method, path, params, basePath)
        return invoke(app, {
          method,
          path,
          ...(params && { params }),
          ...(query && { query }),
          ...(body !== undefined && { body }),
          ...(headers && { headers }),
        })
      },
    },
    {
      name: "replay_request",
      description: "Replay a previously recorded request by id (dev-only).",
      input: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      call: async (args) => {
        const id = requireString(args.id, "id")
        const r = rec.find(id)
        if (!r) return { error: "request_not_found" }
        const method = requireMethod(r.method)
        assertAllowedTarget(app, method, r.path, undefined, basePath)
        return invoke(app, {
          method,
          path: r.path,
          query: Object.fromEntries(Object.entries(r.query)),
          headers: r.headers,
          ...(r.body !== undefined && {
            body: safeParseJson(r.body),
          }),
        })
      },
    },
    {
      name: "analyze_performance",
      description:
        "Inspect production Bun.serve route compilation tiers, actionable optimization findings, and live observed latency per route.",
      input: {
        type: "object",
        properties: {
          method: { type: "string" },
          path: { type: "string" },
          includeClean: { type: "boolean" },
        },
        additionalProperties: false,
      },
      call: (args) => {
        const methodFilter = args.method !== undefined ? requireMethod(args.method) : undefined
        const pathFilter =
          args.path !== undefined ? requireString(args.path, "path").toLowerCase() : undefined
        if (args.includeClean !== undefined && typeof args.includeClean !== "boolean") {
          throw badParams("`includeClean` must be a boolean.")
        }
        const includeClean = args.includeClean ?? true

        const profile = inspectPerformance(app, {
          ignorePlugins: ["@hyper/dev-mcp"],
          excludeInternal: true,
        })
        const allFindings = analyzeAppFindings(profile)

        // Aggregate live recorded latencies per route (`METHOD /route`).
        const latencyBuckets = new Map<string, number[]>()
        for (const req of rec.requests(200)) {
          const key = `${req.method.toUpperCase()} ${req.route ?? req.path}`
          let arr = latencyBuckets.get(key)
          if (!arr) {
            arr = []
            latencyBuckets.set(key, arr)
          }
          arr.push(req.durationMs)
        }

        const findings = allFindings.filter((f) => {
          if (f.scope === "app") return true
          if (methodFilter && f.route && !f.route.startsWith(`${methodFilter} `)) return false
          if (pathFilter && f.route && !f.route.toLowerCase().includes(pathFilter)) return false
          return true
        })

        const findingCountByRoute = new Map<string, number>()
        for (const f of findings) {
          if (f.route) findingCountByRoute.set(f.route, (findingCountByRoute.get(f.route) ?? 0) + 1)
          if (f.routes) {
            for (const r of f.routes) {
              if (r !== f.route) {
                findingCountByRoute.set(r, (findingCountByRoute.get(r) ?? 0) + 1)
              }
            }
          }
        }

        const routes = profile.routes
          .filter((r) => {
            if (methodFilter && r.method !== methodFilter) return false
            if (pathFilter && !r.path.toLowerCase().includes(pathFilter)) return false
            const key = `${r.method} ${r.path}`
            if (
              !includeClean &&
              r.blockers.length === 0 &&
              (findingCountByRoute.get(key) ?? 0) === 0
            ) {
              return false
            }
            return true
          })
          .map((r) => {
            const key = `${r.method} ${r.path}`
            const samples = latencyBuckets.get(key)
            return {
              method: r.method,
              path: r.path,
              tier: r.tier,
              nativeRoute: r.nativeRoute,
              handlerShape: r.handlerShape,
              middlewareTags: r.middlewareTags,
              blockers: r.blockers,
              hintCount: findingCountByRoute.get(key) ?? 0,
              ...(samples !== undefined &&
                samples.length > 0 && { observed: summarizeLatency(samples) }),
            }
          })

        return {
          summary: profile.summary,
          appFlags: profile.appFlags,
          routes,
          findings,
          guardrails: PERF_SECURITY_GUARDRAILS,
        }
      },
    },
  ]
}

function summarizeLatency(samples: readonly number[]): {
  readonly count: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly maxMs: number
} {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (p: number): number => {
    const idx = Math.min(sorted.length - 1, Math.floor(p * sorted.length))
    return Math.round((sorted[idx] ?? 0) * 100) / 100
  }
  return {
    count: sorted.length,
    p50Ms: at(0.5),
    p95Ms: at(0.95),
    maxMs: at(1),
  }
}

const SECRET_NAME =
  /^(authorization|proxy-authorization|cookie|set-cookie|.*(password|passwd|secret|token|api[-_]?key|credential).*)$/i

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const direct = headers[name]
  if (direct !== undefined) return direct
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

function maskBody(body: string, headers: Record<string, string>): string {
  if (body.length === 0) return ""
  const mediaType =
    headerValue(headers, "content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  if (mediaType === "application/x-www-form-urlencoded") {
    const out = new URLSearchParams()
    for (const [k, v] of new URLSearchParams(body)) {
      out.append(k, SECRET_NAME.test(k) ? "[redacted]" : v)
    }
    return out.toString()
  }
  const parsed = safeParseJson(body)
  if (parsed !== null && typeof parsed === "object") {
    return JSON.stringify(mask(parsed))
  }
  return "[redacted]"
}

/** `replay_request` still uses the real values; an agent only needs to see the shape. */
function maskRequest(r: RecordedRequest): RecordedRequest {
  return {
    ...r,
    headers: mask(r.headers) as Record<string, string>,
    query: mask(r.query) as Record<string, string>,
    ...(r.body !== undefined && {
      body: maskBody(r.body, r.headers),
    }),
  }
}

function mask(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object") return value
  if (depth >= MAX_MASK_DEPTH) return "[max-depth]"
  if (Array.isArray(value)) return value.map((item) => mask(item, depth + 1))
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      SECRET_NAME.test(k) ? "[redacted]" : mask(v, depth + 1),
    ]),
  )
}

function publicRoutes(app: HyperApp): readonly Route[] {
  return app.routeList.filter((r) => !r.meta.internal)
}

function safeParseJson(s: string): unknown {
  try {
    return JSON.parse(s)
  } catch {
    return s
  }
}
