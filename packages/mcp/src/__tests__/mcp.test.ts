import { describe, expect, test } from "bun:test"
import { type Middleware, Hyper, app, clientIp, created, ok, route } from "@hyper/core"
import { auditMcp, formatAuditHuman, mcpServer, protectedResourceMetadata } from "../index.ts"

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

describe("@hyper/mcp security", () => {
  const requireToken: Middleware = ({ req, next }) =>
    req.headers.get("authorization") === "Bearer good" || req.headers.get("cookie") === "sid=good"
      ? next()
      : Response.json({ error: "unauthorized" }, { status: 401 })
  ;(requireToken as { __hyperTag?: string }).__hyperTag = "@hyper/auth-jwt"

  const mcp = { description: "d" }
  const built = new Hyper({ security: { headers: true } })
    .post("/open", { meta: { name: "open", mcp } }, () => ok({ ok: true }))
    .get("/boom", { meta: { name: "boom", mcp } }, () => {
      throw new Error("password=hunter2")
    })
    .get("/ip", { meta: { name: "ip", mcp } }, ({ req }) => ok({ ip: clientIp(req) }))
    .use(
      "/orders",
      new Hyper()
        .use(requireToken)
        .get("/:id", { meta: { name: "order", mcp } }, ({ params }) => ok({ id: params.id }))
        .delete("/:id", { meta: { name: "remove", mcp } }, () => ok({ ok: true })),
    )
    .build()
  const srv = mcpServer(built)

  const rpc = async (
    method: string,
    params?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; text: string }> => {
    const res = await srv.handle(
      new Request("http://local/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    )
    return { status: res.status, text: await res.text() }
  }
  const order = { name: "order", arguments: { params: { id: "1" } } }

  test("a tool call carries the caller's credentials", async () => {
    expect((await rpc("tools/call", order)).text).toContain("401")
    for (const headers of [{ authorization: "Bearer good" }, { cookie: "sid=good" }]) {
      expect((await rpc("tools/call", order, headers as Record<string, string>)).text).toContain(
        '"structuredContent":{"id":"1"}',
      )
    }
  })

  test("refuses foreign web origins and non-JSON requests", async () => {
    expect((await rpc("tools/list", {}, { origin: "https://evil.example" })).status).toBe(403)
    expect((await rpc("tools/list", {}, { origin: "http://localhost:6274" })).status).toBe(200)
    expect((await rpc("tools/list", {}, { "content-type": "text/plain" })).status).toBe(415)
  })

  test("lists path params and doesn't leak handler errors", async () => {
    const tools = srv.manifest.tools
    expect(tools.find((t) => t.name === "order")?.inputSchema).toEqual({
      type: "object",
      properties: {
        params: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      },
      required: ["params"],
    })
    expect((await rpc("tools/call", { name: "order" })).text).toContain("missing path param :id")
    expect((await rpc("tools/call", { name: "boom" })).text).not.toContain("hunter2")
  })

  test("a handler sees the MCP caller's IP", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: srv.handle })
    try {
      const res = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "ip" },
        }),
      })
      expect(await res.text()).toContain('"structuredContent":{"ip":"127.0.0.1"}')
    } finally {
      server.stop(true)
    }
  })

  test("the audit recognises auth middleware and flags open mutations", () => {
    const report = auditMcp(built)
    const byName = Object.fromEntries(report.tools.map((t) => [t.name, t.requiresAuth]))
    expect(byName).toEqual({ open: false, boom: false, ip: false, order: true, remove: true })
    expect(report.unauthenticatedMutations).toEqual(["open"])
    expect(formatAuditHuman(report)).toContain("without auth: open")
  })

  test("rejects prototype-pollution keys and deeply nested JSON-RPC payloads", async () => {
    const proto = await srv.handle(
      new Request("http://local/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"__proto__":{"admin":true}}}',
      }),
    )
    expect(proto.status).toBe(400)

    const deep = await srv.handle(
      new Request("http://local/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `{"jsonrpc":"2.0","id":1,"method":"ping","params":${"[".repeat(70)}1${"]".repeat(70)}}`,
      }),
    )
    expect(deep.status).toBe(400)
  })

  test("applies baseline security headers on all MCP responses and respects security.headers: false", async () => {
    const okRes = await srv.handle(
      new Request("http://local/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    )
    expect(okRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(okRes.headers.get("x-frame-options")).toBe("DENY")

    const deniedRes = await srv.handle(
      new Request("http://local/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    )
    expect(deniedRes.status).toBe(403)
    expect(deniedRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(deniedRes.headers.get("x-frame-options")).toBe("DENY")

    const noHeadersApp = app({
      security: { headers: false },
      routes: [
        route
          .get("/items")
          .meta({ name: "items", mcp: { description: "Items" } })
          .handle(() => ok([])),
      ],
    })
    const noHeadersSrv = mcpServer(noHeadersApp)
    const noHeadersRes = await noHeadersSrv.handle(
      new Request("http://local/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    )
    expect(noHeadersRes.headers.get("x-content-type-options")).toBeNull()
  })

  test("does not leak duck-typed error objects with numeric .code or crash on null throws", async () => {
    let throwValue: unknown = { code: 23505, message: "secret_db_constraint_leak", data: "secret" }
    const guarded = mcpServer(built, {
      authorize: () => {
        throw throwValue
      },
    })

    const send = () =>
      guarded.handle(
        new Request("http://local/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "open" },
          }),
        }),
      )

    const duckRes = await send()
    const duckBody = (await duckRes.json()) as {
      error: { code: number; message: string; data?: unknown }
    }
    expect(duckBody.error.code).toBe(-32603)
    expect(duckBody.error.message).toBe("internal error")
    expect(duckBody.error.data).toBeUndefined()

    for (const primitive of [null, undefined]) {
      throwValue = primitive
      const primRes = await send()
      const primBody = (await primRes.json()) as { error: { code: number; message: string } }
      expect(primBody.error.code).toBe(-32603)
      expect(primBody.error.message).toBe("internal error")
    }
  })

  test("rejects non-http(s) loopback origins and non-exact application/json content types", async () => {
    for (const origin of ["ws://localhost:3000", "ftp://localhost", "file://localhost"]) {
      expect((await rpc("ping", undefined, { origin })).status).toBe(403)
    }

    for (const ct of ["application/json-patch+json", "application/jsonx", "text/plain"]) {
      expect((await rpc("ping", undefined, { "content-type": ct })).status).toBe(415)
    }

    expect(
      (await rpc("ping", undefined, { "content-type": "Application/JSON; charset=utf-8" })).status,
    ).toBe(200)
  })
})

describe("@hyper/mcp OAuth 2.1 Resource Server (RFC 9728 / 8707 / 6750)", () => {
  const buildOAuthMcp = () => {
    const a = buildApp()
    const oauthConfig = {
      resource: "https://api.example.com/mcp",
      authorizationServers: ["https://auth.example.com"],
      scopesSupported: ["users:read", "users:write"],
      resourceDocumentation: "https://docs.example.com/mcp",
      toolScopes: {
        "users.create": ["users:write"],
      },
      verifyToken: (token: string) => {
        if (token === "read-token") {
          return {
            sub: "u_1",
            audience: "https://api.example.com/mcp",
            scopes: "users:read",
          }
        }
        if (token === "write-token") {
          return {
            sub: "u_1",
            audience: ["https://api.example.com/mcp", "https://other.example.com"],
            scopes: ["users:read", "users:write"],
          }
        }
        if (token === "wrong-aud") {
          return {
            sub: "u_1",
            audience: "https://different-api.example.com/mcp",
            scopes: ["users:read", "users:write"],
          }
        }
        if (token === "throws") {
          throw new Error("internal_jwks_secret_boom")
        }
        return false as const
      },
    }
    return { srv: mcpServer(a, { oauth: oauthConfig }), oauthConfig }
  }

  test("boot validation rejects non-HTTPS resource/issuer, fragments, and empty authorizationServers", () => {
    const a = buildApp()
    expect(() =>
      mcpServer(a, {
        oauth: {
          resource: "http://api.example.com/mcp",
          authorizationServers: ["https://auth.example.com"],
          verifyToken: () => null,
        },
      }),
    ).toThrow(/must use https/)

    expect(() =>
      mcpServer(a, {
        oauth: {
          resource: "https://api.example.com/mcp#frag",
          authorizationServers: ["https://auth.example.com"],
          verifyToken: () => null,
        },
      }),
    ).toThrow(/fragment/)

    expect(() =>
      mcpServer(a, {
        oauth: {
          resource: "https://api.example.com/mcp",
          authorizationServers: [],
          verifyToken: () => null,
        },
      }),
    ).toThrow(/at least one/)
  })

  test("serves RFC 9728 metadata at both root and path-scoped well-known URLs and via standalone helper", async () => {
    const { srv, oauthConfig } = buildOAuthMcp()

    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const res = await srv.handle(new Request(`https://api.example.com${path}`))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        resource: "https://api.example.com/mcp",
        authorization_servers: ["https://auth.example.com"],
        bearer_methods_supported: ["header"],
        scopes_supported: ["users:read", "users:write"],
        resource_documentation: "https://docs.example.com/mcp",
      })
    }

    const standalone = protectedResourceMetadata(oauthConfig)
    expect(standalone.status).toBe(200)
    expect((await standalone.json()).resource).toBe("https://api.example.com/mcp")
  })

  test("returns 401 with RFC 9728 WWW-Authenticate on missing, invalid, throwing, or wrong-audience tokens", async () => {
    const { srv } = buildOAuthMcp()
    const post = (token?: string) =>
      srv.handle(
        new Request("https://api.example.com/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token && { authorization: `Bearer ${token}` }),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      )

    const missing = await post()
    expect(missing.status).toBe(401)
    expect(missing.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp"',
    )

    // Falsy return fails closed
    const bad = await post("bogus")
    expect(bad.status).toBe(401)
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"')

    // Thrown error fails closed and never leaks message
    const thrown = await post("throws")
    expect(thrown.status).toBe(401)
    expect(await thrown.text()).not.toContain("internal_jwks_secret_boom")

    // RFC 8707 audience mismatch rejected
    const wrongAud = await post("wrong-aud")
    expect(wrongAud.status).toBe(401)
    expect(wrongAud.headers.get("www-authenticate")).toContain('error="invalid_token"')
  })

  test("enforces per-tool scopes with 403 insufficient_scope challenge and allows authorized calls", async () => {
    const { srv } = buildOAuthMcp()
    const call = (tool: string, token: string) =>
      srv.handle(
        new Request("https://api.example.com/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: tool, arguments: {} },
          }),
        }),
      )

    // read-token can call users.list
    const listOk = await call("users.list", "read-token")
    expect(listOk.status).toBe(200)

    // read-token lacks users:write for users.create -> 403 insufficient_scope
    const denied = await call("users.create", "read-token")
    expect(denied.status).toBe(403)
    expect(denied.headers.get("www-authenticate")).toBe(
      'Bearer error="insufficient_scope", scope="users:write", resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp"',
    )

    // write-token has users:write -> succeeds
    const writeOk = await call("users.create", "write-token")
    expect(writeOk.status).toBe(200)
    expect(await writeOk.text()).toContain('"structuredContent":{"id":"u2"}')
  })

  test("unions requiredScopes + toolScopes on 403 challenge, passes principal to authorize, and handles 100 concurrent mixed requests", async () => {
    const a = buildApp()
    const seenSubs: string[] = []
    const srv = mcpServer(a, {
      authorize: ({ principal }) => {
        if (principal?.sub) seenSubs.push(principal.sub)
        return principal?.sub !== "blocked"
      },
      oauth: {
        resource: "https://api.example.com/mcp",
        authorizationServers: ["https://auth.example.com"],
        requiredScopes: ["mcp:read"],
        toolScopes: { "users.create": ["users:write"] },
        verifyToken: (token) => {
          if (token === "base-only") {
            return { sub: "u_base", audience: "https://api.example.com/mcp", scopes: ["mcp:read"] }
          }
          if (token === "full") {
            return {
              sub: "u_full",
              audience: "https://api.example.com/mcp",
              scopes: ["mcp:read", "users:write"],
            }
          }
          if (token === "blocked") {
            return {
              sub: "blocked",
              audience: "https://api.example.com/mcp",
              scopes: ["mcp:read", "users:write"],
            }
          }
          return null
        },
      },
    })

    // Incremental scope challenge must include BOTH requiredScopes and toolScopes
    const inc = await srv.handle(
      new Request("https://api.example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer base-only",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "users.create" },
        }),
      }),
    )
    expect(inc.status).toBe(403)
    expect(inc.headers.get("www-authenticate")).toContain('scope="mcp:read users:write"')

    // authorize receives verified principal and blocks sub="blocked"
    const blockedRes = await srv.handle(
      new Request("https://api.example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer blocked",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "users.list" },
        }),
      }),
    )
    expect(((await blockedRes.json()) as { error: { code: number } }).error.code).toBe(-32001)
    expect(seenSubs).toContain("blocked")

    // Pressure test: 100 concurrent mixed authenticated/unauthenticated/wrong-scope requests
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => {
        const mode = i % 4
        if (mode === 0) {
          return srv.handle(
            new Request("https://api.example.com/.well-known/oauth-protected-resource/mcp"),
          )
        }
        const token = mode === 1 ? undefined : mode === 2 ? "base-only" : "full"
        return srv.handle(
          new Request("https://api.example.com/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token && { authorization: `Bearer ${token}` }),
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: i,
              method: "tools/call",
              params: { name: "users.create" },
            }),
          }),
        )
      }),
    )
    for (let i = 0; i < results.length; i++) {
      const expected = i % 4 === 0 ? 200 : i % 4 === 1 ? 401 : i % 4 === 2 ? 403 : 200
      expect(results[i]!.status).toBe(expected)
    }
  })

  test("RFC 8707 fails closed when principal omits audience unless allowMissingAudience is enabled", async () => {
    const a = buildApp()
    const verifyToken = (token: string) => {
      if (token === "no-aud") return { sub: "u_no_aud", scopes: ["users:read"] }
      if (token === "wrong-aud") {
        return { sub: "u_wrong", audience: "https://other.example.com", scopes: ["users:read"] }
      }
      return null
    }

    const strictSrv = mcpServer(a, {
      oauth: {
        resource: "https://api.example.com/mcp",
        authorizationServers: ["https://auth.example.com"],
        verifyToken,
      },
    })

    const post = (target: ReturnType<typeof mcpServer>, token: string) =>
      target.handle(
        new Request("https://api.example.com/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }),
      )

    const rejected = await post(strictSrv, "no-aud")
    expect(rejected.status).toBe(401)
    expect(rejected.headers.get("www-authenticate")).toContain('error="invalid_token"')
    expect(rejected.headers.get("x-content-type-options")).toBe("nosniff")

    const optInSrv = mcpServer(a, {
      oauth: {
        resource: "https://api.example.com/mcp",
        authorizationServers: ["https://auth.example.com"],
        allowMissingAudience: true,
        verifyToken,
      },
    })

    expect((await post(optInSrv, "no-aud")).status).toBe(200)
    // Explicit wrong audience is still rejected even when allowMissingAudience is true.
    expect((await post(optInSrv, "wrong-aud")).status).toBe(401)
  })

  test("requireToolScopes guards config.toolScopes with Object.hasOwn against prototype keys", async () => {
    const a = new Hyper().get("/ping", () => ({ ok: true })).build()
    const srv = mcpServer(a, {
      oauth: {
        resource: "https://api.example.com/mcp",
        authorizationServers: ["https://auth.example.com"],
        toolScopes: { ping: ["read"] },
        verifyToken: () => ({
          subject: "u1",
          audience: "https://api.example.com/mcp",
          scopes: ["read"],
        }),
      },
    })
    const res = await srv.handle(
      new Request("https://api.example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer valid",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "hasOwnProperty", arguments: {} },
        }),
      }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { error?: { code: number } }
    // Clean -32601 unknown tool instead of -32603 unhandled TypeError.
    expect(body.error?.code).toBe(-32601)
  })

  test("tools/list includes outputSchema from 2xx object responses and preserves HyperError data on -32602", async () => {
    const outSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate: (v: unknown) => ({ value: v }),
        jsonSchema: {
          input: () => ({
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          }),
          output: () => ({
            type: "object",
            properties: { id: { type: "string" }, total: { type: "number" } },
            required: ["id", "total"],
          }),
        },
      },
    }
    const a = new Hyper()
      .get(
        "/orders/:id",
        {
          meta: { name: "orders.get", mcp: { description: "Fetch an order" } },
          responses: { 200: outSchema },
          throws: { 404: outSchema },
        },
        ({ params }) => ({ id: params.id, total: 99 }),
      )
      .build()
    const srv = mcpServer(a)

    const listRes = await srv.handle(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    )
    const listBody = (await listRes.json()) as {
      result: { tools: Array<{ name: string; outputSchema?: Record<string, unknown> }> }
    }
    expect(listBody.result.tools[0]?.outputSchema).toEqual({
      type: "object",
      properties: { id: { type: "string" }, total: { type: "number" } },
      required: ["id", "total"],
    })
    expect(srv.manifest.tools[0]?.throws).toEqual([404])

    // Missing required path param throws HyperError in invoke -> JSON-RPC -32602 with structured data
    const badRes = await srv.handle(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "orders.get", arguments: {} },
        }),
      }),
    )
    const badBody = (await badRes.json()) as {
      error?: { code: number; message: string; data?: { code?: string } }
    }
    expect(badBody.error?.code).toBe(-32602)
    expect(badBody.error?.data?.code).toBeDefined()
  })
})
