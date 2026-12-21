/**
 * Minimal MCP server — JSON-RPC 2.0 over HTTP POST / stdio pipes.
 *
 * We implement the subset needed for tools:
 *   - initialize
 *   - tools/list
 *   - tools/call
 *
 * Anything declared with `meta.mcp = { description }` becomes a tool.
 * Tool invocation funnels through the shared `app.invoke()` path so
 * middleware, logging, and validation run exactly once.
 */

import type { HttpMethod, HyperApp, MCPManifest } from "@hyper/core"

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
  readonly handle: (req: Request) => Promise<Response>
  readonly manifest: MCPManifest
  readonly listTools: () => readonly { name: string; description: string }[]
  readonly callTool: (name: string, args: unknown) => Promise<unknown>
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
  readonly authorize?: (args: { toolName: string; req: Request }) => boolean | Promise<boolean>
  /** Server identity (surfaced on initialize). */
  readonly info?: { name: string; version: string }
}

export function mcpServer(app: HyperApp, cfg: McpServerConfig = {}): McpServer {
  const manifest = cfg.manifest ?? app.toMCPManifest()
  const byName = new Map(manifest.tools.map((t) => [t.name, t]))
  const listedTools = manifest.tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }))
  const summaryTools = manifest.tools.map((t) => ({ name: t.name, description: t.description }))
  const serverInfo = cfg.info ?? { name: "hyper-mcp", version: "0.0.0" }

  const callTool = async (name: string, args: unknown): Promise<unknown> => {
    const tool = byName.get(name)
    if (!tool) throw rpcError(-32601, `unknown tool: ${name}`)
    const input = (args ?? {}) as {
      params?: Record<string, string>
      query?: Record<string, unknown>
      body?: unknown
    }
    const result = await app.invoke({
      method: tool.method as HttpMethod,
      path: tool.path,
      ...(input.params && { params: input.params }),
      ...(input.query && { query: input.query }),
      ...(input.body !== undefined && { body: input.body }),
    })
    if (result.status >= 400) {
      throw rpcError(-32000, `tool failed with ${result.status}`, result.data)
    }
    return result.data
  }

  const handle = async (req: Request): Promise<Response> => {
    if (req.method !== "POST") {
      return json(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "expected POST" } },
        405,
      )
    }
    let msg: JsonRpcRequest
    try {
      msg = (await req.json()) as JsonRpcRequest
    } catch {
      return json(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
        400,
      )
    }
    try {
      switch (msg.method) {
        case "initialize":
          return rpcOk(msg.id ?? null, {
            protocolVersion: negotiateProtocolVersion(msg.params),
            serverInfo,
            capabilities: { tools: {} },
          })
        case "notifications/initialized":
          return new Response(null, { status: 202 })
        case "ping":
          return rpcOk(msg.id ?? null, {})
        case "tools/list":
          return rpcOk(msg.id ?? null, {
            tools: listedTools,
          })
        case "tools/call": {
          const params = (msg.params ?? {}) as { name: string; arguments?: unknown }
          if (cfg.authorize) {
            const ok = await cfg.authorize({ toolName: params.name, req })
            if (!ok) {
              return rpcErr(msg.id ?? null, -32001, `unauthorized: ${params.name}`)
            }
          }
          const output = await callTool(params.name, params.arguments)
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
      const err = e as { code?: number; message?: string; data?: unknown }
      return rpcErr(msg.id ?? null, err.code ?? -32000, err.message ?? "server error", err.data)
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

function json(body: unknown, status: number): Response {
  return status === 200 ? Response.json(body) : Response.json(body, { status })
}
