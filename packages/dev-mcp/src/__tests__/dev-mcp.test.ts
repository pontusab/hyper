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
      "analyze_performance",
      "get_route",
      "invoke_route",
      "list_routes",
      "recent_errors",
      "recent_requests",
      "replay_request",
    ])
  })

  test("list_routes omits internal routes and omits structuredContent for array output", async () => {
    const r = await call("tools/call", { name: "list_routes" })
    const result = r.result as {
      content: { type: string; text: string }[]
      structuredContent?: unknown
    }
    expect(result.structuredContent).toBeUndefined()
    const routes = JSON.parse(result.content[0]!.text) as { path: string }[]
    expect(routes.map((x) => x.path)).toEqual(["/hi"])
  })

  test("recent_requests records handled requests", async () => {
    await fetchLocal(new Request("http://local/hi"))
    const r = await call("tools/call", {
      name: "recent_requests",
      arguments: { limit: 10 },
    })
    const result = r.result as {
      content: { type: string; text: string }[]
      structuredContent?: unknown
    }
    expect(result.structuredContent).toBeUndefined()
    const list = JSON.parse(result.content[0]!.text) as { path: string }[]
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

  test("masks form-urlencoded bodies, redacts non-JSON text bodies, and caps masking depth at 64", async () => {
    const rec = new DevRecorder()
    const formRoute = route.post("/form").handle(() => "ok")
    const textRoute = route.post("/raw").handle(() => "ok")
    const b = app({
      routes: [formRoute, textRoute],
      plugins: [devMcp({ enabled: true, recorder: rec })],
    })

    await fetchLocal(
      new Request("http://localhost/form", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
        body: "email=ada%40example.com&password=super_secret_pw&api_key=sk_live_999",
      }),
      b,
    )

    await fetchLocal(
      new Request("http://localhost/raw", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "Authorization: Bearer raw_plain_secret_xyz",
      }),
      b,
    )

    // Deeply nested object (> 64 levels) pushed directly to verify recursion depth cap.
    let nested: Record<string, unknown> = { password: "deep_secret" }
    for (let i = 0; i < 80; i++) nested = { child: nested }
    rec.push({
      id: "deep-1",
      method: "POST",
      path: "/deep",
      status: 200,
      durationMs: 1,
      startedAt: Date.now(),
      headers: { "content-type": "application/json" },
      query: {},
      body: JSON.stringify(nested),
    })

    const shown = await fetchLocal(
      new Request("http://localhost/.hyper/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "recent_requests", arguments: { limit: 10 } },
        }),
      }),
      b,
    )
    const body = (await shown.json()) as {
      result: { content: { text: string }[]; structuredContent?: unknown }
    }
    const items = JSON.parse(body.result.content[0]!.text) as { path: string; body?: string }[]

    const deepItem = items.find((x) => x.path === "/deep")!
    expect(deepItem.body).toContain("[max-depth]")
    expect(deepItem.body).not.toContain("deep_secret")

    const textItem = items.find((x) => x.path === "/raw")!
    expect(textItem.body).toBe("[redacted]")
    expect(textItem.body).not.toContain("raw_plain_secret_xyz")

    const formItem = items.find((x) => x.path === "/form")!
    const formParams = new URLSearchParams(formItem.body)
    expect(formParams.get("email")).toBe("ada@example.com")
    expect(formParams.get("password")).toBe("[redacted]")
    expect(formParams.get("api_key")).toBe("[redacted]")
    expect(formItem.body).not.toContain("super_secret_pw")
    expect(formItem.body).not.toContain("sk_live_999")
  })

  test("isolates internal routes and dev-mcp base path in invoke_route, before, and onError", async () => {
    let internalExecuted = false
    const rec = new DevRecorder()
    const pub = route.get("/pub").handle(() => "pub")
    const internalOk = route
      .get("/__internal/:id")
      .meta({ internal: true })
      .handle(() => {
        internalExecuted = true
        return "secret_internal"
      })
    const internalBoom = route
      .get("/__internal_boom")
      .meta({ internal: true })
      .handle(() => {
        throw new Error("internal_secret_crash")
      })
    const b = app({
      routes: [pub, internalOk, internalBoom],
      plugins: [devMcp({ enabled: true, recorder: rec })],
    })

    // Trigger internal route error — must NOT be recorded in recent_errors or recent_requests.
    await fetchLocal(new Request("http://localhost/__internal_boom"), b)
    expect(rec.errors(10)).toHaveLength(0)
    expect(rec.requests(10)).toHaveLength(0)

    const callOnB = async (params: unknown) => {
      const res = await fetchLocal(
        new Request("http://localhost/.hyper/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
        }),
        b,
      )
      return (await res.json()) as { result?: unknown; error?: { code: number; message: string } }
    }

    // Rejects internal routes (exact, parameterized, traversal) and dev-mcp base path.
    for (const target of [
      { method: "GET", path: "/__internal/42" },
      { method: "GET", path: "/__internal/:id", params: { id: "42" } },
      { method: "GET", path: "/pub/../__internal/42" },
      { method: "POST", path: "/.hyper/mcp" },
    ]) {
      const res = await callOnB({ name: "invoke_route", arguments: target })
      expect(res.error?.code).toBe(-32000)
      expect(internalExecuted).toBe(false)
    }
  })

  test("validates tool arguments, clamps RingBuffer limits, and enforces strict headers/origins", async () => {
    // Recorder clamps negative, fractional, NaN, and Infinity limits without RangeError.
    const rec = new DevRecorder()
    rec.push({
      id: "r1",
      method: "GET",
      path: "/a",
      status: 200,
      durationMs: 1,
      startedAt: Date.now(),
      headers: {},
      query: {},
    })
    expect(rec.requests(-5)).toEqual([])
    expect(rec.requests(0.5)).toEqual([])
    expect(rec.requests(1.9)).toHaveLength(1)
    expect(rec.requests(Number.NaN)).toHaveLength(1)
    expect(rec.errors(-1)).toEqual([])

    // Invalid tool arguments return -32602.
    const badMethod = await call("tools/call", {
      name: "invoke_route",
      arguments: { method: "BREW", path: "/hi" },
    })
    expect((badMethod.error as { code: number }).code).toBe(-32602)

    const badPath = await call("tools/call", {
      name: "get_route",
      arguments: { method: "GET", path: 123 },
    })
    expect((badPath.error as { code: number }).code).toBe(-32602)

    const badLimit = await call("tools/call", {
      name: "recent_requests",
      arguments: { limit: "ten" },
    })
    expect((badLimit.error as { code: number }).code).toBe(-32602)

    // Case-insensitive exact Content-Type, Host, and http(s) Origin checks.
    const mixedCaseOk = await fetchLocal(
      new Request("http://LOCALHOST:3000/.hyper/mcp", {
        method: "POST",
        headers: {
          host: "LOCALHOST:3000",
          "content-type": "Application/JSON; charset=utf-8",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    )
    expect(mixedCaseOk.status).toBe(200)

    const prefixCtRejected = await fetchLocal(
      new Request("http://localhost/.hyper/mcp", {
        method: "POST",
        headers: { "content-type": "application/json-patch+json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    )
    expect(prefixCtRejected.status).toBe(415)

    for (const origin of ["ws://localhost:3000", "ftp://localhost", "file://localhost"]) {
      const denied = await fetchLocal(
        new Request("http://localhost/.hyper/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", origin },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }),
      )
      expect(denied.status).toBe(403)
    }

    // Unreadable/oversized body without Content-Length omits `body` instead of storing `""`.
    const oversizedRec = new DevRecorder()
    const upload = route.post("/upload").handle(() => "ok")
    const uploadApp = app({
      routes: [upload],
      plugins: [devMcp({ enabled: true, recorder: oversizedRec })],
    })
    await fetchLocal(
      new Request("http://localhost/upload", {
        method: "POST",
        body: "a".repeat(70_000),
      }),
      uploadApp,
    )
    expect(oversizedRec.requests(1)[0]?.body).toBeUndefined()

    // Non-HyperError thrown inside a tool call does not leak internal error messages.
    class ExplodingRecorder extends DevRecorder {
      override requests(): never {
        throw new Error("internal_recorder_secret_leak")
      }
    }
    const explodingApp = app({
      routes: [hi],
      plugins: [devMcp({ enabled: true, recorder: new ExplodingRecorder() })],
    })
    const errRes = await fetchLocal(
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
      explodingApp,
    )
    const errBody = (await errRes.json()) as { error: { code: number; message: string } }
    expect(errBody.error.code).toBe(-32603)
    expect(errBody.error.message).toBe("internal error")

    // Mixed intra-segment and relative-path internal routes must also be blocked by invoke_route.
    const mixedInternal = route
      .get("/internal/export-:id.csv")
      .meta({ internal: true })
      .handle(() => ({ secret: true }))
    const relInternal = route
      .get("internal/secret")
      .meta({ internal: true })
      .handle(() => ({ secret: true }))
    const guardedApp = app({
      routes: [hi, mixedInternal, relInternal],
      plugins: [devMcp({ enabled: true })],
    })
    for (const target of ["/internal/export-42.csv", "/internal/secret"]) {
      const r = await fetchLocal(
        new Request("http://localhost/.hyper/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "invoke_route", arguments: { method: "GET", path: target } },
          }),
        }),
        guardedApp,
      )
      const body = (await r.json()) as { error?: { message: string } }
      expect(body.error?.message).toContain("internal route")
    }
  })

  test("analyze_performance simulates production tiers ignoring @hyper/dev-mcp and joins live latency", async () => {
    const rec = new DevRecorder()
    const ping = route.get("/ping").handle(() => "pong")
    const constJson = route.get("/info").handle(() => ({ service: "demo", ok: true }))
    const hidden = route
      .get("/internal/debug")
      .meta({ internal: true })
      .handle(() => ({ secret: true }))

    const a = app({
      routes: [ping, constJson, hidden],
      plugins: [devMcp({ enabled: true, recorder: rec })],
    })

    // Generate live traffic so DevRecorder has latency samples for GET /info
    await fetchLocal(new Request("http://localhost/info"), a)
    await fetchLocal(new Request("http://localhost/info"), a)

    const res = await fetchLocal(
      new Request("http://localhost/.hyper/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "analyze_performance",
            arguments: { includeClean: true },
          },
        }),
      }),
      a,
    )
    expect(res.status).toBe(200)
    const rpc = (await res.json()) as {
      result: { content: Array<{ text: string }> }
    }
    const data = JSON.parse(rpc.result.content[0]!.text) as {
      summary: { total: number; nativeCount: number }
      routes: Array<{
        method: string
        path: string
        tier: string
        observed?: { count: number; p50Ms: number; p95Ms: number; maxMs: number }
      }>
      findings: Array<{ id: string; route?: string }>
      guardrails: string[]
    }

    // Internal routes (both /.hyper/mcp and /internal/debug) must be excluded
    expect(data.routes.some((r) => r.path.includes("internal") || r.path.includes(".hyper"))).toBe(
      false,
    )
    expect(data.summary.total).toBe(2)

    // Production simulation ignores @hyper/dev-mcp middleware so routes stay on native fast paths
    const infoRoute = data.routes.find((r) => r.path === "/info")
    expect(infoRoute?.tier).toBe("native-direct-pure")
    expect(infoRoute?.observed?.count).toBe(2)
    expect(infoRoute?.observed?.p50Ms).toBeGreaterThanOrEqual(0)

    // Must not nag about @hyper/dev-mcp being mounted while inside dev-mcp
    expect(data.findings.some((f) => f.id === "perf-dev-mcp-enabled")).toBe(false)
    // Should detect the constant JSON static candidate on /info
    expect(
      data.findings.some((f) => f.id === "perf-static-route-candidate" && f.route === "GET /info"),
    ).toBe(true)
    expect(data.guardrails.length).toBeGreaterThan(0)
  })
})
