import { describe, expect, test } from "bun:test"
import { Hyper, type StandardSchemaV1, createError, problemJson } from "../index.ts"

const chatSchema: StandardSchemaV1<{ text: string }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate(value) {
      if (
        value &&
        typeof value === "object" &&
        typeof (value as { text?: unknown }).text === "string" &&
        (value as { text: string }).text.length > 0
      ) {
        return { value: { text: (value as { text: string }).text } }
      }
      return { issues: [{ message: "text must be a non-empty string", path: ["text"] }] }
    },
  },
}

function connectWs(url: string, headers?: Record<string, string>, protocols?: string | string[]) {
  // Bun's WebSocket supports custom headers in the 2nd options arg.
  return new WebSocket(url, {
    ...(headers && { headers }),
    ...(protocols && { protocols: Array.isArray(protocols) ? protocols : [protocols] }),
  } as unknown as string[])
}

function nextMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const onMsg = (e: MessageEvent) => {
      cleanup()
      resolve(String(e.data))
    }
    const onErr = (e: Event) => {
      cleanup()
      reject(e)
    }
    const cleanup = () => {
      ws.removeEventListener("message", onMsg)
      ws.removeEventListener("error", onErr)
    }
    ws.addEventListener("message", onMsg)
    ws.addEventListener("error", onErr)
  })
}

function waitOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve()
  return new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true })
    ws.addEventListener("error", (e) => reject(e), { once: true })
  })
}

describe("Hyper .ws() WebSocket routes", () => {
  test("room pub/sub, schema validation, auto-reply, and close lifecycle", async () => {
    const closedRooms: string[] = []
    const app = new Hyper().ws("/chat/:room", {
      message: chatSchema,
      open({ ws, params }) {
        ws.subscribe(params.room)
        ws.send(JSON.stringify({ joined: params.room }))
      },
      onMessage({ ws, params, message }) {
        ws.publish(params.room, JSON.stringify({ broadcast: message.text }))
        return { ack: message.text }
      },
      close({ ws, params }) {
        ws.unsubscribe(params.room)
        closedRooms.push(params.room)
      },
    })

    expect(app.websocket).toBeDefined()
    app.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const base = `ws://127.0.0.1:${app.server!.port}`
      const a = connectWs(`${base}/chat/lobby`)
      const b = connectWs(`${base}/chat/lobby`)

      const [aJoin, bJoin] = await Promise.all([nextMessage(a), nextMessage(b)])
      expect(JSON.parse(aJoin)).toEqual({ joined: "lobby" })
      expect(JSON.parse(bJoin)).toEqual({ joined: "lobby" })

      const aAckP = nextMessage(a)
      const bCastP = nextMessage(b)
      a.send(JSON.stringify({ text: "hello" }))

      expect(JSON.parse(await aAckP)).toEqual({ ack: "hello" })
      expect(JSON.parse(await bCastP)).toEqual({ broadcast: "hello" })

      // Invalid message -> structured validation error frame (does not crash or disconnect)
      const badP = nextMessage(a)
      a.send(JSON.stringify({ text: "" }))
      const badFrame = JSON.parse(await badP) as { error: { code: string } }
      expect(badFrame.error.code).toBe("validation_failed")

      // Prototype-pollution payload rejected
      const protoP = nextMessage(a)
      a.send('{"__proto__":{"admin":true},"text":"hi"}')
      const protoFrame = JSON.parse(await protoP) as { error: { code: string } }
      expect(protoFrame.error.code).toBe("prototype_pollution_rejected")

      // Connection still alive after validation errors
      const stillOkP = nextMessage(a)
      a.send(JSON.stringify({ text: "still here" }))
      expect(JSON.parse(await stillOkP)).toEqual({ ack: "still here" })

      a.close()
      b.close()
      await Bun.sleep(25)
      expect(closedRooms).toEqual(["lobby", "lobby"])
    } finally {
      await app.close(false)
    }
  })

  test("runs middleware + .derive() BEFORE upgrade and formats rejected handshakes with formatError", async () => {
    const app = new Hyper({ formatError: problemJson() })
      .derive(({ req }) => {
        const token = req.headers.get("authorization")
        return { user: token === "Bearer valid" ? { id: "u_1" } : null }
      })
      .use(({ ctx, next }) => {
        if (!ctx.user) {
          throw createError({ status: 401, code: "unauthorized", message: "Sign in required" })
        }
        return next()
      })
      .ws("/private", {
        open({ ws, ctx }) {
          ws.send(JSON.stringify({ userId: ctx.user!.id }))
        },
      })

    app.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const httpBase = `http://127.0.0.1:${app.server!.port}`
      const wsBase = `ws://127.0.0.1:${app.server!.port}`

      // Unauthenticated request rejected BEFORE upgrade with RFC 9457 401
      const denied = await fetch(`${httpBase}/private`)
      expect(denied.status).toBe(401)
      expect(denied.headers.get("content-type")).toBe("application/problem+json; charset=utf-8")

      // Authenticated WebSocket upgrade succeeds and sees derived ctx.user
      const ws = connectWs(`${wsBase}/private`, { authorization: "Bearer valid" })
      const first = await nextMessage(ws)
      expect(JSON.parse(first)).toEqual({ userId: "u_1" })
      ws.close()
    } finally {
      await app.close(false)
    }
  })

  test("CSWSH Origin protection refuses foreign origins by default and allows allowedOrigins + loopback", async () => {
    const app = new Hyper().ws("/secure", {
      allowedOrigins: ["https://app.example.com"],
      open({ ws }) {
        ws.send("welcome")
      },
    })

    app.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const httpBase = `http://127.0.0.1:${app.server!.port}`
      const wsBase = `ws://127.0.0.1:${app.server!.port}`

      // Foreign browser origin -> 403 Forbidden
      const evil = await fetch(`${httpBase}/secure`, {
        headers: {
          origin: "https://evil.example",
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      })
      expect(evil.status).toBe(403)
      expect(await evil.text()).toContain("ws_origin_forbidden")

      // Plain HTTP without upgrade -> 426 Upgrade Required
      const plain = await fetch(`${httpBase}/secure`)
      expect(plain.status).toBe(426)

      // Allowed origin -> connects cleanly
      const allowedWs = connectWs(`${wsBase}/secure`, { origin: "https://app.example.com" })
      expect(await nextMessage(allowedWs)).toBe("welcome")
      allowedWs.close()

      // Loopback origin against loopback server -> connects cleanly (local dev)
      const localWs = connectWs(`${wsBase}/secure`, { origin: "http://localhost:5173" })
      expect(await nextMessage(localWs)).toBe("welcome")
      localWs.close()

      // Loopback origin against non-loopback (production) host -> rejected with 403
      const prodRejected = await app.fetch(
        new Request("https://api.example.com/secure", {
          headers: { origin: "http://localhost:5173" },
        }),
      )
      expect(prodRejected.status).toBe(403)
    } finally {
      await app.close(false)
    }
  })

  test("sync throws and async rejections inside callbacks never crash the server and route to error()", async () => {
    const captured: string[] = []
    const app = new Hyper()
      .get("/health", () => ({ alive: true }))
      .ws("/flaky", {
        onMessage({ raw }) {
          if (raw === "sync-boom") throw new Error("sync failure")
          if (raw === "async-boom") return Promise.reject(new Error("async failure"))
          return "ok"
        },
        error({ ws, error }) {
          captured.push(error instanceof Error ? error.message : String(error))
          ws.send("handled")
        },
      })

    app.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const base = `127.0.0.1:${app.server!.port}`
      const ws = connectWs(`ws://${base}/flaky`)
      await waitOpen(ws)

      const r1 = nextMessage(ws)
      ws.send("sync-boom")
      expect(await r1).toBe("handled")

      const r2 = nextMessage(ws)
      ws.send("async-boom")
      expect(await r2).toBe("handled")

      const r3 = nextMessage(ws)
      ws.send("ping")
      expect(await r3).toBe("ok")

      expect(captured).toEqual(["sync failure", "async failure"])
      // HTTP server still alive and healthy
      expect(await (await fetch(`http://${base}/health`)).json()).toEqual({ alive: true })
      ws.close()
    } finally {
      await app.close(false)
    }
  })

  test("sub-app mounting preserves .ws() routes, prefixes, middleware, and subprotocol negotiation", async () => {
    const sub = new Hyper().ws("/stream/:topic", {
      subprotocols: ["v1.hyper"],
      open({ ws, params }) {
        ws.send(`sub:${params.topic}`)
      },
    })

    const root = new Hyper()
      .use(({ req, next }) => {
        if (req.headers.get("x-key") !== "secret") {
          throw createError({ status: 403, code: "forbidden", message: "bad key" })
        }
        return next()
      })
      .use("/realtime", sub)

    expect(root.websocket).toBeDefined()
    root.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const base = `127.0.0.1:${root.server!.port}`
      // Missing parent middleware header -> 403
      expect((await fetch(`http://${base}/realtime/stream/news`)).status).toBe(403)

      // Valid header + subprotocol -> connects and negotiates v1.hyper
      const ws = connectWs(`ws://${base}/realtime/stream/news`, { "x-key": "secret" }, [
        "v2.unknown",
        "v1.hyper",
      ])
      expect(await nextMessage(ws)).toBe("sub:news")
      expect(ws.protocol).toBe("v1.hyper")
      ws.close()
    } finally {
      await root.close(false)
    }
  })

  test("allowAnyOrigin opt-out, HTTP-only zero overhead, and sub-app websocket config rejection", async () => {
    // HTTP-only app does not attach a Bun websocket handler
    const httpOnly = new Hyper().get("/ping", () => "pong")
    expect(httpOnly.websocket).toBeUndefined()

    // Mounting a sub-app with server-level websocket limits throws fail-closed
    const subWithLimits = new Hyper({ websocket: { idleTimeout: 30 } }).ws("/s", {})
    expect(() => new Hyper().use("/rt", subWithLimits)).toThrow(/websocket/)

    // Explicit allowAnyOrigin: true accepts foreign browser origins
    const openWs = new Hyper().ws("/public", {
      allowAnyOrigin: true,
      open({ ws }) {
        ws.send("open")
      },
    })
    openWs.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const ws = connectWs(`ws://127.0.0.1:${openWs.server!.port}/public`, {
        origin: "https://any-origin.example",
      })
      expect(await nextMessage(ws)).toBe("open")
      ws.close()
    } finally {
      await openWs.close(false)
    }
  })

  test("rejects deeply nested WebSocket JSON frames before JSON.parse", async () => {
    const passthrough: StandardSchemaV1 = {
      "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) },
    }
    const app = new Hyper().ws("/depth", {
      message: passthrough,
      onMessage({ message }) {
        return { echoed: message }
      },
    })
    app.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const ws = connectWs(`ws://127.0.0.1:${app.server!.port}/depth`)
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true })
        ws.addEventListener("error", (e) => reject(e), { once: true })
      })
      // 100 levels exceeds default maxJsonDepth (64)
      ws.send("[".repeat(100) + "]".repeat(100))
      const reply = JSON.parse(await nextMessage(ws)) as { error?: { code?: string } }
      expect(reply.error?.code).toBe("json_too_deep")
      ws.close()
    } finally {
      await app.close(false)
    }
  })
})
