/**
 * @hyper/dev-mcp — localhost-only MCP server embedded under /.hyper/mcp.
 *
 *   app({ plugins: [devMcp({ enabled: process.env.NODE_ENV !== "production" })] })
 *
 * Safety:
 *   - Hard-disabled unless enabled=true (or NODE_ENV !== "production").
 *   - Denies requests not coming from loopback.
 *   - Never projects routes tagged `meta.internal: true`.
 */

import type { HyperApp, HyperPlugin } from "@hyper/core"
import { DevRecorder } from "./recorder.ts"
import { type DevTool, buildTools } from "./tools.ts"

export { DevRecorder } from "./recorder.ts"
export type { RecordedError, RecordedRequest } from "./recorder.ts"
export { buildTools } from "./tools.ts"
export type { DevTool } from "./tools.ts"

export interface DevMcpConfig {
  readonly enabled?: boolean
  /** URL path the dev MCP server lives at. Default: /.hyper/mcp */
  readonly path?: string
  /** Extra IP prefixes permitted in addition to 127.* and ::1. */
  readonly allowedHosts?: readonly string[]
  readonly recorder?: DevRecorder
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"])

function fastPathname(rawUrl: string): string {
  let afterScheme: number
  if (rawUrl.charCodeAt(4) === 58 /* ':' */) {
    afterScheme = 7
  } else if (rawUrl.charCodeAt(5) === 58 /* ':' */) {
    afterScheme = 8
  } else {
    const idx = rawUrl.indexOf("://")
    if (idx < 0) return "/"
    afterScheme = idx + 3
  }
  const pathStart = rawUrl.indexOf("/", afterScheme)
  if (pathStart < 0) return "/"
  const qIdx = rawUrl.indexOf("?", pathStart)
  const hIdx = rawUrl.indexOf("#", pathStart)
  const end = qIdx < 0 ? hIdx : hIdx < 0 ? qIdx : qIdx < hIdx ? qIdx : hIdx
  return end < 0 ? rawUrl.slice(pathStart) : rawUrl.slice(pathStart, end)
}

export function devMcp(config: DevMcpConfig = {}): HyperPlugin {
  const enabled = config.enabled ?? process.env.NODE_ENV !== "production"
  // Zero production overhead: register no request hooks when disabled so
  // production apps stay on Bun.serve's native compiled route fast path.
  if (!enabled) {
    return { name: "@hyper/dev-mcp" }
  }
  const base = config.path ?? "/.hyper/mcp"
  const recorder = config.recorder ?? new DevRecorder()
  const allowed = new Set([...LOOPBACK, ...(config.allowedHosts ?? [])])
  let tools: readonly DevTool[] = []
  let appRef: HyperApp | undefined

  const requestIds = new WeakMap<Request, string>()
  const startTimes = new WeakMap<Request, number>()

  return {
    name: "@hyper/dev-mcp",
    build(app) {
      appRef = app
      tools = buildTools(app, recorder)
    },
    request: {
      preRoute({ req }) {
        if (fastPathname(req.url) !== base) return
        if (!isLocal(req, allowed)) {
          return new Response(JSON.stringify({ error: "forbidden" }), {
            status: 403,
            headers: { "content-type": "application/json" },
          })
        }
        if (req.method !== "POST") {
          return new Response(JSON.stringify({ error: "method_not_allowed" }), {
            status: 405,
            headers: { "content-type": "application/json" },
          })
        }
        const headerVersion = req.headers.get("mcp-protocol-version")
        if (headerVersion !== null && !SUPPORTED_MCP_PROTOCOLS.has(headerVersion)) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32600,
                message: `unsupported MCP-Protocol-Version: ${headerVersion}`,
              },
            }),
            { status: 400, headers: { "content-type": "application/json; charset=utf-8" } },
          )
        }
        return req
          .json()
          .catch(() => null)
          .then((body) => {
            if (!isValidJsonRpc(body)) {
              return new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: null,
                  error: { code: -32600, message: "bad request" },
                }),
                { status: 400, headers: { "content-type": "application/json; charset=utf-8" } },
              )
            }
            return handle(body, tools)
          })
      },
      before({ req }) {
        requestIds.set(req, crypto.randomUUID())
        startTimes.set(req, performance.now())
      },
      async after({ req, res, route }) {
        if (!appRef) return
        if (route?.meta.internal) return
        const pathname = fastPathname(req.url)
        if (pathname === base) return
        const url = new URL(req.url)
        recorder.push({
          id: requestIds.get(req) ?? crypto.randomUUID(),
          method: req.method,
          path: pathname,
          ...(route?.path !== undefined && { route: route.path }),
          status: res.status,
          durationMs: performance.now() - (startTimes.get(req) ?? performance.now()),
          startedAt: Date.now(),
          headers: Object.fromEntries(req.headers.entries()),
          query: Object.fromEntries(url.searchParams.entries()),
          ...(req.body
            ? {
                body: await req
                  .clone()
                  .text()
                  .catch(() => ""),
              }
            : {}),
        })
      },
      onError({ req, error, route }) {
        recorder.pushError({
          id: requestIds.get(req) ?? crypto.randomUUID(),
          method: req.method,
          path: fastPathname(req.url),
          ...(route?.path !== undefined && { route: route.path }),
          at: Date.now(),
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
        })
      },
    },
  }
}

interface JsonRpc {
  readonly jsonrpc: "2.0"
  readonly id?: string | number | null
  readonly method: string
  readonly params?: unknown
}

const LATEST_MCP_PROTOCOL_VERSION = "2025-11-25"
const SUPPORTED_MCP_PROTOCOLS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"])

function isValidJsonRpc(v: unknown): v is JsonRpc {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false
  const obj = v as Record<string, unknown>
  if (obj.jsonrpc !== "2.0" || typeof obj.method !== "string" || obj.method.length === 0) {
    return false
  }
  if ("id" in obj && obj.id !== null && typeof obj.id !== "string" && typeof obj.id !== "number") {
    return false
  }
  return true
}

function negotiateProtocolVersion(params: unknown): string {
  const requested =
    params && typeof params === "object"
      ? (params as { protocolVersion?: unknown }).protocolVersion
      : undefined
  if (typeof requested === "string" && SUPPORTED_MCP_PROTOCOLS.has(requested)) {
    return requested
  }
  return LATEST_MCP_PROTOCOL_VERSION
}

async function handle(rpc: JsonRpc, tools: readonly DevTool[]): Promise<Response> {
  if (!("id" in rpc) && rpc.method.startsWith("notifications/")) {
    return new Response(null, { status: 202 })
  }
  switch (rpc.method) {
    case "initialize": {
      const protocolVersion = negotiateProtocolVersion(rpc.params)
      return json(
        {
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "hyper-dev", version: "0.0.0" },
          },
        },
        { "mcp-protocol-version": protocolVersion },
      )
    }
    case "notifications/initialized":
      return new Response(null, { status: 202 })
    case "ping":
      return json({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        result: {},
      })
    case "tools/list":
      return json({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        result: {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.input,
          })),
        },
      })
    case "tools/call": {
      const p =
        rpc.params && typeof rpc.params === "object"
          ? (rpc.params as { name?: unknown; arguments?: Record<string, unknown> })
          : undefined
      if (typeof p?.name !== "string" || p.name.length === 0) {
        return json({
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          error: { code: -32602, message: "missing tool name" },
        })
      }
      const tool = tools.find((t) => t.name === p.name)
      if (!tool) {
        return json({
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          error: { code: -32601, message: `unknown tool: ${p.name}` },
        })
      }
      try {
        const value = await tool.call(p.arguments ?? {})
        return json({
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          result: {
            content: [{ type: "text", text: JSON.stringify(value) }],
            structuredContent: value,
          },
        })
      } catch (e) {
        return json({
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          error: {
            code: -32000,
            message: e instanceof Error ? e.message : String(e),
          },
        })
      }
    }
    default:
      return json({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        error: { code: -32601, message: `unknown method: ${rpc.method}` },
      })
  }
}

function json(o: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(o), {
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  })
}

function extractHostName(rawHost: string): string {
  const trimmed = rawHost.trim()
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]")
    return close > 1 ? trimmed.slice(1, close) : trimmed
  }
  const colon = trimmed.indexOf(":")
  return colon < 0 ? trimmed : trimmed.slice(0, colon)
}

function isLocal(req: Request, allowed: Set<string>): boolean {
  const host = extractHostName(req.headers.get("host") ?? "")
  if (allowed.has(host)) return true
  // When behind a proxy / inside Bun.serve, fall back to x-forwarded-for.
  const xff = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
  if (xff && allowed.has(xff)) return true
  return !host || host === "local"
}

/** @deprecated Use {@link devMcp}. */
export const devMcpPlugin: typeof devMcp = devMcp
