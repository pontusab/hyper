import { describe, expect, test } from "bun:test"
import { app, created, ok, route } from "@hyper/core"
import { auditMcp, mcpServer } from "../index.ts"

function buildApp() {
  return app({
    routes: [
      route
        .get("/users")
        .meta({ name: "users.list", mcp: { description: "List users" } })
        .handle(() => ok([{ id: "u1" }])),
      route
        .post("/users")
        .meta({ name: "users.create", mcp: { description: "Create a user" } })
        .handle(() => created({ id: "u2" })),
      route.get("/health").handle(() => ok({ ok: true })), // not MCP-exposed
    ],
  })
}

describe("@hyper/mcp", () => {
  test("manifest contains only mcp-annotated routes", () => {
    const a = buildApp()
    const srv = mcpServer(a)
    expect(srv.manifest.tools.map((t) => t.name).sort()).toEqual(["users.create", "users.list"])
  })

  test("tools/list over JSON-RPC", async () => {
    const a = buildApp()
    const srv = mcpServer(a)
    const res = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    )
    const body = (await res.json()) as { result: { tools: { name: string }[] } }
    expect(body.result.tools.map((t) => t.name).sort()).toEqual(["users.create", "users.list"])
  })

  test("tools/call funnels through app.invoke()", async () => {
    const a = buildApp()
    const srv = mcpServer(a)
    const res = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "users.list", arguments: {} },
        }),
      }),
    )
    const body = (await res.json()) as {
      result: { content: { type: string; text: string }[] }
    }
    expect(JSON.parse(body.result.content[0]!.text)).toEqual([{ id: "u1" }])
  })

  test("tools/call POST with body", async () => {
    const a = buildApp()
    const srv = mcpServer(a)
    const res = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "users.create", arguments: { body: { name: "Ada" } } },
        }),
      }),
    )
    const body = (await res.json()) as {
      result: { content: { text: string }[] }
    }
    expect(JSON.parse(body.result.content[0]!.text)).toEqual({ id: "u2" })
  })

  test("unknown tool returns JSON-RPC error", async () => {
    const a = buildApp()
    const srv = mcpServer(a)
    const res = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "nope" },
        }),
      }),
    )
    const body = (await res.json()) as { error: { code: number } }
    expect(body.error.code).toBe(-32601)
  })

  test("authorize hook gates tool calls", async () => {
    const a = buildApp()
    const srv = mcpServer(a, { authorize: () => false })
    const res = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "users.list" },
        }),
      }),
    )
    const body = (await res.json()) as { error: { code: number } }
    expect(body.error.code).toBe(-32001)
  })

  test("auditMcp reports exposed count and auth hints", () => {
    const a = buildApp()
    const report = auditMcp(a)
    expect(report.exposedCount).toBe(2)
    expect(report.total).toBe(3)
  })

  test("initialize negotiates latest MCP protocol version and handles ping + notifications/initialized", async () => {
    const a = buildApp()
    const srv = mcpServer(a)

    const initLatest = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      }),
    )
    const initLatestBody = (await initLatest.json()) as { result: { protocolVersion: string } }
    expect(initLatestBody.result.protocolVersion).toBe("2025-11-25")
    expect(initLatest.headers.get("mcp-protocol-version")).toBe("2025-11-25")

    const initCompat = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: { protocolVersion: "2025-03-26" },
        }),
      }),
    )
    const initCompatBody = (await initCompat.json()) as { result: { protocolVersion: string } }
    expect(initCompatBody.result.protocolVersion).toBe("2025-03-26")
    expect(initCompat.headers.get("mcp-protocol-version")).toBe("2025-03-26")

    const notif = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      }),
    )
    expect(notif.status).toBe(202)

    const cancelled = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled" }),
      }),
    )
    expect(cancelled.status).toBe(202)

    const ping = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
      }),
    )
    expect(((await ping.json()) as { result: unknown }).result).toEqual({})
  })

  test("rejects malformed JSON-RPC, unsupported MCP-Protocol-Version, and invalid tools/call params", async () => {
    const a = buildApp()
    const srv = mcpServer(a)

    for (const badBody of [
      "null",
      "123",
      "[]",
      "{}",
      '{"jsonrpc":"1.0","method":"ping"}',
      '{"jsonrpc":"2.0","method":""}',
      '{"jsonrpc":"2.0","id":{},"method":"ping"}',
    ]) {
      const res = await srv.handle(
        new Request("http://local", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: badBody,
        }),
      )
      expect(res.status).toBe(400)
      const json = (await res.json()) as { error: { code: number } }
      expect(json.error.code).toBe(-32600)
    }

    const badVer = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2099-01-01",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    )
    expect(badVer.status).toBe(400)

    const missingTool = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: {} }),
      }),
    )
    expect(((await missingTool.json()) as { error: { code: number } }).error.code).toBe(-32602)

    // Object result includes structuredContent; array result omits it per MCP spec
    const objCall = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "users.create", arguments: {} },
        }),
      }),
    )
    const objBody = (await objCall.json()) as { result: { structuredContent?: unknown } }
    expect(objBody.result.structuredContent).toEqual({ id: "u2" })

    const arrCall = await srv.handle(
      new Request("http://local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "users.list", arguments: {} },
        }),
      }),
    )
    const arrBody = (await arrCall.json()) as { result: { structuredContent?: unknown } }
    expect(arrBody.result.structuredContent).toBeUndefined()
  })

  test("pressure test: 200 concurrent mixed JSON-RPC requests", async () => {
    const a = buildApp()
    const srv = mcpServer(a)
    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) => {
        const mode = i % 4
        const body =
          mode === 0
            ? { jsonrpc: "2.0", id: i, method: "ping" }
            : mode === 1
              ? { jsonrpc: "2.0", id: i, method: "tools/list" }
              : mode === 2
                ? { jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "users.create" } }
                : { jsonrpc: "2.0", method: "notifications/initialized" }
        return srv.handle(
          new Request("http://local", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "mcp-protocol-version": "2025-11-25",
            },
            body: JSON.stringify(body),
          }),
        )
      }),
    )
    for (let i = 0; i < results.length; i++) {
      expect(results[i]!.status).toBe(i % 4 === 3 ? 202 : 200)
    }
  })
})
