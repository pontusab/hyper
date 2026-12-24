/**
 * @hyper/dev-mcp — localhost-only MCP server embedded under /.hyper/mcp.
 *
 *   app({ plugins: [devMcp({ enabled: process.env.NODE_ENV !== "production" })] })
 *
 * Safety:
 *   - Hard-disabled unless enabled=true (or NODE_ENV !== "production").
 *   - Only accepts connections from this machine, going by the socket address.
 *   - Rejects foreign `Host` and `Origin` headers, so a web page you visit can't call it.
 *   - Masks credentials in recorded requests before showing them.
 *   - Never projects routes tagged `meta.internal: true`.
 */

import {
  type HyperApp,
  HyperError,
  type HyperPlugin,
  PrototypePollutionError,
  clientIp,
  parseJsonBody,
  readTextBody,
  requestPathname,
} from "@hyper/core"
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
  /**
   * Extra client IPs and hostnames to accept besides loopback, such as a container's gateway
   * address. Anyone who can reach these can read recorded traffic and call any route.
   */
  readonly allowedHosts?: readonly string[]
  readonly recorder?: DevRecorder
}

const LOOPBACK = ["127.0.0.1", "::1", "localhost"]
const MAX_RECORDED_BODY = 64 * 1024

export function devMcp(config: DevMcpConfig = {}): HyperPlugin {
  const enabled = config.enabled ?? process.env.NODE_ENV !== "production"
  // Zero production overhead: register no request hooks when disabled so
  // production apps stay on Bun.serve's native compiled route fast path.
  if (!enabled) {
    return { name: "@hyper/dev-mcp" }
  }
  const base = config.path ?? "/.hyper/mcp"
  const recorder = config.recorder ?? new DevRecorder()
  const allowed = new Set(
    [...LOOPBACK, ...(config.allowedHosts ?? [])].map((h) => h.trim().toLowerCase()),
  )
  let tools: readonly DevTool[] = []
  let appRef: HyperApp | undefined

  const requestIds = new WeakMap<Request, string>()
  const startTimes = new WeakMap<Request, number>()
  const bodies = new WeakMap<Request, string>()

  return {
    name: "@hyper/dev-mcp",
    build(app) {
      appRef = app
      tools = buildTools(app, recorder, { basePath: base })
    },
    request: {
      preRoute({ req }) {
        if (requestPathname(req) !== base) return
        const denied = whyDenied(req, allowed)
        if (denied !== null) {
          return Response.json({ error: "forbidden", message: denied }, { status: 403 })
        }
        if (req.method !== "POST") {
          return new Response(JSON.stringify({ error: "method_not_allowed" }), {
            status: 405,
            headers: { "content-type": "application/json" },
          })
        }
        // Browsers can send other types cross-origin without a preflight.
        if (!isJsonContentType(req.headers.get("content-type"))) {
          return Response.json({ error: "unsupported_media_type" }, { status: 415 })
        }
        const headerVersion = req.headers.get("mcp-protocol-version")
        if (headerVersion !== null && !SUPPORTED_MCP_PROTOCOLS.has(headerVersion)) {
          return rpcErrorResponse(
            null,
            -32600,
            `unsupported MCP-Protocol-Version: ${headerVersion}`,
            400,
          )
        }
        return parseJsonBody(req, { maxBytes: MAX_RECORDED_BODY }).then(
          (body) => {
            if (!isValidJsonRpc(body)) {
              return rpcErrorResponse(null, -32600, "bad request", 400)
            }
            return handle(body, tools)
          },
          (e) => {
            const status = e instanceof HyperError ? e.status : 400
            const message =
              e instanceof PrototypePollutionError || e instanceof HyperError
                ? e.message
                : "bad request"
            return rpcErrorResponse(null, -32600, message, status)
          },
        )
      },
      async before({ req, route }) {
        if (route?.meta.internal || requestPathname(req) === base) return
        requestIds.set(req, crypto.randomUUID())
        startTimes.set(req, performance.now())
        // By `after`, the body has been consumed.
        const size = Number(req.headers.get("content-length") ?? 0)
        if (req.body && size <= MAX_RECORDED_BODY) {
          try {
            bodies.set(req, await readTextBody(req.clone(), { maxBytes: MAX_RECORDED_BODY }))
          } catch {
            // Omit unreadable or oversized bodies instead of storing "".
          }
        }
      },
      after({ req, res, route }) {
        if (!appRef) return
        if (route?.meta.internal) return
        const pathname = requestPathname(req)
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
          ...(bodies.has(req) && { body: bodies.get(req)! }),
        })
      },
      onError({ req, error, route }) {
        if (route?.meta.internal || requestPathname(req) === base) return
        recorder.pushError({
          id: requestIds.get(req) ?? crypto.randomUUID(),
          method: req.method,
          path: requestPathname(req),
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
          ? (rpc.params as { name?: unknown; arguments?: unknown })
          : undefined
      const id = rpc.id ?? null
      if (typeof p?.name !== "string" || p.name.length === 0) {
        return rpcErrorResponse(id, -32602, "missing tool name")
      }
      if (
        p.arguments !== undefined &&
        (p.arguments === null || typeof p.arguments !== "object" || Array.isArray(p.arguments))
      ) {
        return rpcErrorResponse(id, -32602, "arguments must be an object")
      }
      const tool = tools.find((t) => t.name === p.name)
      if (!tool) {
        return rpcErrorResponse(id, -32601, `unknown tool: ${p.name}`)
      }
      try {
        const value = await tool.call((p.arguments as Record<string, unknown> | undefined) ?? {})
        const isRecord = value !== null && typeof value === "object" && !Array.isArray(value)
        return json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(value) }],
            ...(isRecord && { structuredContent: value }),
          },
        })
      } catch (e) {
        if (e instanceof HyperError) {
          return rpcErrorResponse(id, e.status === 400 ? -32602 : -32000, e.message)
        }
        console.error("hyper: dev-mcp tool call failed:", e)
        return rpcErrorResponse(id, -32603, "internal error")
      }
    }
    default:
      return rpcErrorResponse(rpc.id ?? null, -32601, `unknown method: ${rpc.method}`)
  }
}

function json(o: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(o), {
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  })
}

function rpcErrorResponse(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

function isJsonContentType(header: string | null): boolean {
  if (!header) return false
  return header.split(";", 1)[0]!.trim().toLowerCase() === "application/json"
}

function extractHostName(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase()
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]")
    return close > 1 ? trimmed.slice(1, close) : trimmed
  }
  const colon = trimmed.indexOf(":")
  return colon < 0 ? trimmed : trimmed.slice(0, colon)
}

function whyDenied(req: Request, allowed: ReadonlySet<string>): string | null {
  const ip = clientIp(req)
  if (ip === null) {
    return "Can't see the caller's IP. Pass the server along: `fetch: (req, server) => app.fetch(req, server)`."
  }
  if (!ip.startsWith("127.") && !allowed.has(ip)) {
    return `${ip} is not a local address.`
  }
  // DNS rebinding points an attacker's domain at 127.0.0.1, so a local socket isn't enough.
  const host = extractHostName(req.headers.get("host") ?? new URL(req.url).host)
  if (!allowed.has(host)) return `Host "${host}" is not allowed.`
  const origin = req.headers.get("origin")
  if (origin !== null) {
    if (!URL.canParse(origin)) return `Origin "${origin}" is not allowed.`
    const parsed = new URL(origin)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return `Origin "${origin}" is not allowed.`
    }
    const name = extractHostName(parsed.host)
    if (!allowed.has(name)) return `Origin "${origin}" is not allowed.`
  }
  return null
}
