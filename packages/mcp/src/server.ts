/**
 * Minimal MCP server — JSON-RPC 2.0 over Streamable HTTP POST.
 *
 * Implements the MCP tool surface (protocol versions 2024-11-05 through 2025-11-25):
 *   - initialize (with protocol version negotiation & MCP-Protocol-Version header)
 *   - notifications/* (202 Accepted)
 *   - ping
 *   - tools/list
 *   - tools/call (with structuredContent for object outputs)
 *
 * Anything declared with `meta.mcp = { description }` becomes a tool.
 * Tool invocation funnels through the shared `app.invoke()` path so
 * middleware, logging, and validation run exactly once. The caller's headers and IP
 * go with it, so auth and rate limits see the same caller they would over HTTP.
 */

import {
  type HttpMethod,
  type HyperApp,
  HyperError,
  type JsonSchemaConverter,
  type MCPManifest,
  PrototypePollutionError,
  clientIp,
  parseJsonBody,
  trackServer,
} from "@hyper/core"
import { type McpOAuthConfig, type McpOAuthPrincipal, compileMcpOAuth } from "./oauth.ts"

export const LATEST_MCP_PROTOCOL_VERSION = "2025-11-25" as const

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const

const SUPPORTED_PROTOCOL_SET: ReadonlySet<string> = new Set(SUPPORTED_MCP_PROTOCOL_VERSIONS)

function negotiateProtocolVersion(params: unknown): string {
  const requested =
    params && typeof params === "object"
      ? (params as { protocolVersion?: unknown }).protocolVersion
      : undefined
  if (typeof requested === "string" && SUPPORTED_PROTOCOL_SET.has(requested)) {
    return requested
  }
  return LATEST_MCP_PROTOCOL_VERSION
}

export interface McpServer {
  /** Pass Bun's `server` as the second argument so rate limits can see the caller's IP. */
  readonly handle: (req: Request, server?: unknown) => Promise<Response>
  readonly manifest: MCPManifest
  readonly listTools: () => readonly { name: string; description: string }[]
  /** `req` supplies the caller's credentials and IP. */
  readonly callTool: (name: string, args: unknown, req?: Request) => Promise<unknown>
}

interface JsonRpcRequest {
  readonly jsonrpc: "2.0"
  readonly id?: number | string | null
  readonly method: string
  readonly params?: unknown
}

interface JsonRpcResponse {
  readonly jsonrpc: "2.0"
  readonly id: number | string | null
  readonly result?: unknown
  readonly error?: { code: number; message: string; data?: unknown }
}

export interface McpServerConfig {
  /** Override the manifest (usually omitted; taken from app). */
  readonly manifest?: MCPManifest
  /** Require auth check on every tool call. Defaults to always-allow. */
  readonly authorize?: (args: {
    toolName: string
    req: Request
    principal?: McpOAuthPrincipal
  }) => boolean | Promise<boolean>
  /** Server identity (surfaced on initialize). */
  readonly info?: { name: string; version: string }
  /**
   * Schema converters from the `openapi-*` components, used to describe tool inputs.
   * Needed for Valibot; Zod v4, ArkType and Effect schemas describe themselves.
   */
  readonly converters?: readonly JsonSchemaConverter[]
  /**
   * Web origins allowed to call this server, such as `"https://app.example.com"`. Other
   * pages are refused so they can't use a visitor's cookies or reach a local server.
   * Loopback origins and clients that send no `Origin` are always allowed.
   */
  readonly allowedOrigins?: readonly string[]
  /**
   * OAuth 2.1 Resource Server protection (RFC 9728 Protected Resource Metadata,
   * RFC 8707 audience binding, and RFC 6750 Bearer `WWW-Authenticate` challenges).
   */
  readonly oauth?: McpOAuthConfig
}

/** Describe the MCP request itself, not the call it carries. */
const NOT_FORWARDED = new Set([
  "accept",
  "accept-encoding",
  "connection",
  "content-encoding",
  "content-length",
  "content-type",
  "expect",
  "host",
  "idempotency-key",
  "if-none-match",
  "if-modified-since",
  "keep-alive",
  "origin",
  "range",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

function forwardedHeaders(req: Request): Record<string, string> {
  const out: Record<string, string> = {}
  req.headers.forEach((value, name) => {
    if (!NOT_FORWARDED.has(name) && !name.startsWith("mcp-")) out[name] = value
  })
  return out
}

function isLoopbackOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) return false
  const { hostname } = new URL(origin)
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
}

function isValidJsonRpc(v: unknown): v is JsonRpcRequest {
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

export function mcpServer(app: HyperApp, cfg: McpServerConfig = {}): McpServer {
  const oauth = cfg.oauth ? compileMcpOAuth(cfg.oauth) : null
  const manifest =
    cfg.manifest ?? app.toMCPManifest(cfg.converters ? { converters: cfg.converters } : {})
  const allowedOrigins = new Set(cfg.allowedOrigins ?? [])
  const maxBytes = app.__config.security?.bodyLimitBytes
  const maxJsonDepth = app.__config.security?.maxJsonDepth
  const rejectProtoKeys = app.__config.security?.rejectProtoKeys
  const byName = new Map(manifest.tools.map((t) => [t.name, t]))
  const listedTools = manifest.tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }))
  const summaryTools = manifest.tools.map((t) => ({ name: t.name, description: t.description }))
  const serverInfo = cfg.info ?? { name: "hyper-mcp", version: "0.0.0" }

  const callTool = async (name: string, args: unknown, req?: Request): Promise<unknown> => {
    const tool = byName.get(name)
    if (!tool) throw rpcError(-32601, `unknown tool: ${name}`)
    const input = (args && typeof args === "object" ? args : {}) as {
      params?: Record<string, string>
      query?: Record<string, unknown>
      body?: unknown
    }
    const ip = req && clientIp(req)
    const result = await app.invoke({
      ...(req && { headers: forwardedHeaders(req) }),
      ...(ip && { clientIp: ip }),
      method: tool.method as HttpMethod,
      path: tool.path,
      params: input.params ?? {},
      ...(input.query && { query: input.query }),
      ...(input.body !== undefined && { body: input.body }),
    })
    if (result.status >= 400) {
      throw rpcError(-32000, `tool failed with ${result.status}`, result.data)
    }
    return result.data
  }

  const handle = async (req: Request, server?: unknown): Promise<Response> => {
    trackServer(server)
    const origin = req.headers.get("origin")
    if (origin !== null && !allowedOrigins.has(origin) && !isLoopbackOrigin(origin)) {
      return refuse(403, `origin ${origin} is not in allowedOrigins`)
    }
    if (oauth && req.method === "GET") {
      const pathname = new URL(req.url).pathname.replace(/\/+$/, "")
      if (oauth.metadataPaths.has(pathname)) {
        return oauth.metadataResponse()
      }
    }
    if (req.method !== "POST") {
      return json(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "expected POST" } },
        405,
      )
    }

    let grantedScopes: ReadonlySet<string> | null = null
    let principal: McpOAuthPrincipal | undefined
    if (oauth) {
      const authResult = await oauth.authenticate(req)
      if (!authResult.ok) return authResult.response
      grantedScopes = authResult.scopes
      principal = authResult.principal
    }

    // Browsers can send other types cross-origin without a preflight.
    if (!req.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      return refuse(415, "expected content-type application/json")
    }

    const headerVersion = req.headers.get("mcp-protocol-version")
    if (headerVersion !== null && !SUPPORTED_PROTOCOL_SET.has(headerVersion)) {
      return json(
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: `unsupported MCP-Protocol-Version: ${headerVersion}`,
          },
        },
        400,
      )
    }

    let raw: unknown
    try {
      raw = await parseJsonBody(req, {
        ...(maxBytes !== undefined && { maxBytes }),
        ...(maxJsonDepth !== undefined && { maxJsonDepth }),
        ...(rejectProtoKeys !== undefined && { rejectProtoKeys }),
      })
    } catch (e) {
      if (e instanceof PrototypePollutionError) return refuse(400, e.message)
      if (e instanceof HyperError) {
        if (e.code === "invalid_json") {
          return json(
            { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
            400,
          )
        }
        return refuse(e.status, e.message)
      }
      return json(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
        400,
      )
    }
    if (!isValidJsonRpc(raw)) {
      return json(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } },
        400,
      )
    }
    const msg = raw

    // Per JSON-RPC 2.0 & MCP Streamable HTTP: notifications receive 202 Accepted with no body.
    if (!("id" in msg) && msg.method.startsWith("notifications/")) {
      return new Response(null, { status: 202 })
    }

    try {
      switch (msg.method) {
        case "initialize": {
          const protocolVersion = negotiateProtocolVersion(msg.params)
          return json(
            {
              jsonrpc: "2.0",
              id: msg.id ?? null,
              result: {
                protocolVersion,
                serverInfo,
                capabilities: { tools: {} },
              },
            },
            200,
            { "mcp-protocol-version": protocolVersion },
          )
        }
        case "notifications/initialized":
          return new Response(null, { status: 202 })
        case "ping":
          return rpcOk(msg.id ?? null, {})
        case "tools/list":
          return rpcOk(msg.id ?? null, {
            tools: listedTools,
          })
        case "tools/call": {
          const params =
            msg.params && typeof msg.params === "object"
              ? (msg.params as { name?: unknown; arguments?: unknown })
              : undefined
          if (typeof params?.name !== "string" || params.name.length === 0) {
            return rpcErr(msg.id ?? null, -32602, "missing tool name")
          }
          if (oauth && grantedScopes) {
            const scopeErr = oauth.requireToolScopes(params.name, grantedScopes)
            if (scopeErr) return scopeErr
          }
          if (cfg.authorize) {
            const ok = await cfg.authorize({
              toolName: params.name,
              req,
              ...(principal !== undefined && { principal }),
            })
            if (!ok) {
              return rpcErr(msg.id ?? null, -32001, `unauthorized: ${params.name}`)
            }
          }
          const output = await callTool(params.name, params.arguments, req)
          const isRecord = output !== null && typeof output === "object" && !Array.isArray(output)
          return rpcOk(msg.id ?? null, {
            content: [{ type: "text", text: JSON.stringify(output) }],
            ...(isRecord && { structuredContent: output }),
          })
        }
        default:
          return rpcErr(msg.id ?? null, -32601, `method not found: ${msg.method}`)
      }
    } catch (e) {
      const id = msg.id ?? null
      // Bad arguments, such as a missing path param.
      if (e instanceof HyperError) return rpcErr(id, -32602, e.message)
      const err = e as { code?: unknown; message?: string; data?: unknown }
      if (typeof err.code === "number") return rpcErr(id, err.code, err.message ?? "", err.data)
      console.error("hyper: MCP request failed:", e)
      return rpcErr(id, -32603, "internal error")
    }
  }

  return {
    handle,
    manifest,
    listTools: () => summaryTools,
    callTool,
  }
}

function rpcError(
  code: number,
  message: string,
  data?: unknown,
): Error & {
  code: number
  data?: unknown
} {
  return Object.assign(new Error(message), { code, data })
}

function rpcOk(id: number | string | null, result: unknown): Response {
  const body: JsonRpcResponse = { jsonrpc: "2.0", id, result }
  return json(body, 200)
}

function rpcErr(
  id: number | string | null,
  code: number,
  message: string,
  data?: unknown,
): Response {
  const body: JsonRpcResponse = {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined && { data }) },
  }
  return json(body, 200)
}

function json(body: unknown, status: number, headers?: Record<string, string>): Response {
  return status === 200 && !headers
    ? Response.json(body)
    : Response.json(body, { status, ...(headers && { headers }) })
}

function refuse(status: number, message: string): Response {
  return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message } }, status)
}
