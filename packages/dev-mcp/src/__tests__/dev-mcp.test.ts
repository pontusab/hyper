import { describe, expect, test } from "bun:test"
import { type HyperApp, app, route, setClientIp } from "@hyper/core"
import { DevRecorder, devMcp } from "../index.ts"

describe("@hyper/dev-mcp", () => {
  const hi = route
    .get("/hi")
    .meta({ name: "hi" })
    .handle(() => "hi")
  const secret = route
    .get("/__secret")
    .meta({ internal: true })
    .handle(() => "s")
  const recorder = new DevRecorder()
  const a = app({
    routes: [hi, secret],
    plugins: [devMcp({ enabled: true, recorder })],
  })

  /** As if the request came over a socket from this machine. */
  function fetchLocal(req: Request, target: HyperApp = a, ip = "127.0.0.1"): Promise<Response> {
    setClientIp(req, ip)
    return Promise.resolve(target.fetch(req))
  }

  async function call(
    method: string,
    params?: unknown,
  ): Promise<{ result?: unknown; error?: unknown }> {
    const res = await fetchLocal(
      new Request("http://localhost/.hyper/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    )
    return (await res.json()) as { result?: unknown; error?: unknown }
  }

  test("initialize advertises tools capability and negotiates MCP protocol version", async () => {
    const r = await call("initialize")
    const res = r.result as { protocolVersion?: string; serverInfo?: { name: string } }
    expect(res.serverInfo?.name).toBe("hyper-dev")
    expect(res.protocolVersion).toBe("2025-11-25")

    const compat = await call("initialize", { protocolVersion: "2024-11-05" })
    expect((compat.result as { protocolVersion?: string }).protocolVersion).toBe("2024-11-05")

    const ping = await call("ping")
    expect(ping.result).toEqual({})
  })

  test("tools/list exposes core introspection tools", async () => {
    const r = await call("tools/list")
    const names = (r.result as { tools: { name: string }[] }).tools.map((t) => t.name).sort()
    expect(names).toEqual([
      "get_route",
      "invoke_route",
      "list_routes",
      "recent_errors",
      "recent_requests",
      "replay_request",
    ])
  })

  test("list_routes omits internal routes", async () => {
    const r = await call("tools/call", { name: "list_routes" })
    const routes = (
      r.result as {
        structuredContent: { path: string }[]
      }
    ).structuredContent
    expect(routes.map((x) => x.path)).toEqual(["/hi"])
  })

  test("recent_requests records handled requests", async () => {
    await fetchLocal(new Request("http://local/hi"))
    const r = await call("tools/call", {
      name: "recent_requests",
      arguments: { limit: 10 },
    })
    const list = (r.result as { structuredContent: { path: string }[] }).structuredContent
    expect(list[0]?.path).toBe("/hi")
  })

  test("invoke_route runs the handler in-process", async () => {
    const r = await call("tools/call", {
      name: "invoke_route",
      arguments: { method: "GET", path: "/hi" },
    })
    const invoked = (r.result as { structuredContent: { status: number; data: string } })
      .structuredContent
    expect(invoked.status).toBe(200)
    expect(invoked.data).toBe("hi")
  })

  test("plugin is a no-op when disabled", async () => {
    const quiet = app({
      routes: [hi],
      plugins: [devMcp({ enabled: false })],
    })
    const res = await quiet.fetch(
      new Request("http://localhost/.hyper/mcp", { method: "POST", body: "{}" }),
    )
    expect(res.status).toBe(404)
  })

  test("handles IPv6 loopback host, rejects non-loopback hosts, bad versions, and accepts notifications", async () => {
    const ipv6Ok = await fetchLocal(
      new Request("http://[::1]:3000/.hyper/mcp", {
        method: "POST",
        headers: { host: "[::1]:3000", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    )
    expect(ipv6Ok.status).toBe(200)

    const remoteDenied = await fetchLocal(
      new Request("http://evil.example.com/.hyper/mcp", {
        method: "POST",
        headers: { host: "evil.example.com", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    )
    expect(remoteDenied.status).toBe(403)

    const badVer = await fetchLocal(
      new Request("http://localhost/.hyper/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "1999-01-01",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    )
    expect(badVer.status).toBe(400)

    const notif = await fetchLocal(
      new Request("http://localhost/.hyper/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled" }),
      }),
    )
    expect(notif.status).toBe(202)
  })

  describe("access control", () => {
    const post = (headers: Record<string, string> = {}, body?: string) =>
      new Request("http://localhost/.hyper/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: body ?? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })

    test("goes by the socket address, not the Host header", async () => {
      const spoofed = post({ host: "localhost", "x-forwarded-for": "127.0.0.1" })
      expect((await fetchLocal(spoofed, a, "203.0.113.9")).status).toBe(403)
      // Unknown caller: the app was called without a server.
      expect((await a.fetch(post({ host: "localhost" }))).status).toBe(403)
    })

    test("refuses web pages and requests that skip the CORS preflight", async () => {
      expect((await fetchLocal(post({ origin: "https://evil.example" }))).status).toBe(403)
      expect((await fetchLocal(post({ origin: "null" }))).status).toBe(403)
      expect((await fetchLocal(post({ origin: "http://localhost:3000" }))).status).toBe(200)
      expect((await fetchLocal(post({ "content-type": "text/plain" }))).status).toBe(415)
    })
  })

  test("records bodies without breaking the handler, and masks credentials", async () => {
    const recorder = new DevRecorder()
    const login = route.post("/login").handle(({ body }) => ({ got: body }))
    const b = app({ routes: [login], plugins: [devMcp({ enabled: true, recorder })] })
    const res = await fetchLocal(
      new Request("http://localhost/login?token=abc", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer s3cret" },
        body: JSON.stringify({ email: "a@b.c", password: "hunter2" }),
      }),
      b,
    )
    expect(res.status).toBe(200)

    const shown = await fetchLocal(
      new Request("http://localhost/.hyper/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "recent_requests" },
        }),
      }),
      b,
    )
    const text = await shown.text()
    expect(text).toContain("a@b.c")
    for (const secret of ["hunter2", "s3cret", "abc"]) expect(text).not.toContain(secret)
    // Replays need the real values.
    expect(recorder.requests(1)[0]?.body).toContain("hunter2")
  })

  test("enforces body limits, rejects prototype-pollution keys, and handles dual-stack loopback", async () => {
    const b = app({ routes: [hi], plugins: [devMcp({ enabled: true })] })
    const sendAs = (ip: string, body: string) => {
      const req = new Request("http://localhost/.hyper/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      })
      setClientIp(req, ip)
      return b.fetch(req)
    }

    // Dual-stack loopback allowed; dual-stack non-loopback rejected.
    expect(
      (await sendAs("::ffff:127.0.0.1", '{"jsonrpc":"2.0","id":1,"method":"ping"}')).status,
    ).toBe(200)
    expect(
      (await sendAs("::ffff:10.0.0.1", '{"jsonrpc":"2.0","id":1,"method":"ping"}')).status,
    ).toBe(403)

    // Prototype pollution rejected.
    expect(
      (
        await sendAs(
          "127.0.0.1",
          '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"__proto__":{"p":1}}}',
        )
      ).status,
    ).toBe(400)

    // Oversized JSON-RPC payload rejected with 413.
    expect(
      (
        await sendAs(
          "127.0.0.1",
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: "x".repeat(70_000) }),
        )
      ).status,
    ).toBe(413)
  })
})
