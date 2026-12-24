import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hyper, clientIp, ok } from "@hyper/core"
import { type NeonOptions, toNeon } from "../index.ts"

const BRIDGE = Symbol.for("neon.websocket.bridge")

/** Stands in for the socket the Neon Functions runtime returns. */
class FakeSocket extends EventTarget {
  readyState = 1
  bufferedAmount = 0
  binaryType = "blob"
  readonly sent: unknown[] = []
  closed: { code: number | undefined; reason: string | undefined } | null = null

  send(message: unknown): void {
    this.sent.push(message)
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason }
    this.readyState = 3
    this.dispatchEvent(new CloseEvent("close", { code: code ?? 1005, reason: reason ?? "" }))
  }
  open(): void {
    this.dispatchEvent(new Event("open"))
  }
  async receive(data: unknown): Promise<void> {
    this.dispatchEvent(new MessageEvent("message", { data }))
    await Bun.sleep(1)
  }
}

let sockets: { socket: FakeSocket; response: Response; protocol: string | undefined }[] = []

beforeEach(() => {
  sockets = []
  Object.defineProperty(globalThis, BRIDGE, {
    configurable: true,
    value: {
      upgrade(_req: Request, opts?: { protocol?: string }) {
        const entry = {
          socket: new FakeSocket(),
          response: new Response("upgrade"),
          protocol: opts?.protocol,
        }
        sockets.push(entry)
        return entry
      },
    },
  })
})
afterEach(() => {
  Reflect.deleteProperty(globalThis, BRIDGE)
})

const handshake = (path: string, headers: Record<string, string> = {}): Request =>
  new Request(`https://api.test${path}`, { headers: { upgrade: "websocket", ...headers } })

describe("clientIp", () => {
  const ip = async (headers: Record<string, string>, opts?: NeonOptions): Promise<unknown> => {
    const fn = toNeon(
      new Hyper().get("/", ({ req }) => ok({ ip: clientIp(req) })),
      opts,
    )
    const res = await fn.fetch(new Request("https://api.test/", { headers }))
    return ((await res.json()) as { ip: unknown }).ip
  }

  test("uses the entry Neon adds, not ones a caller puts before it", async () => {
    expect(await ip({ "x-forwarded-for": "203.0.113.7" })).toBe("203.0.113.7")
    expect(await ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" })).toBe("203.0.113.7")
  })

  test("ignores other address headers and is null without a proxy", async () => {
    expect(await ip({ "x-real-ip": "6.6.6.6" })).toBeNull()
  })

  test("can be overridden", async () => {
    const opts = { clientIp: (req: Request) => req.headers.get("x-edge-ip") }
    expect(await ip({ "x-edge-ip": "198.51.100.1" }, opts)).toBe("198.51.100.1")
  })
})

describe("WebSockets", () => {
  const app = () =>
    new Hyper({ websocket: { maxPayloadLength: 16, backpressureLimit: 32 } })
      .ws("/echo", {
        subprotocols: ["v1"],
        open: ({ ws }) => void ws.send("welcome"),
        onMessage: ({ raw }) => raw as string,
      })
      .ws("/room", {
        open: ({ ws }) => void ws.subscribe("room"),
        onMessage: ({ ws, raw }) => void ws.publish("room", raw),
      })

  test("returns Neon's response untouched and forwards events", async () => {
    const fn = toNeon(app())
    const res = await fn.fetch(handshake("/echo", { "sec-websocket-protocol": "v1" }))
    const { socket, response, protocol } = sockets[0]!
    expect(res).toBe(response)
    expect(protocol).toBe("v1")
    socket.open()
    await socket.receive("hi")
    await socket.receive(new Uint8Array([1, 2]).buffer)
    expect(socket.sent).toEqual(["welcome", "hi", Buffer.from([1, 2])])
  })

  test("rejects cross-site upgrades before touching the connection", async () => {
    const fn = toNeon(app())
    const res = await fn.fetch(handshake("/echo", { origin: "https://evil.test" }))
    expect(res.status).toBe(403)
    expect(sockets).toHaveLength(0)
  })

  test("answers 426 to plain requests", async () => {
    const res = await toNeon(app()).fetch(new Request("https://api.test/echo"))
    expect(res.status).toBe(426)
  })

  test("closes on oversized messages with a code Neon accepts", async () => {
    await toNeon(app()).fetch(handshake("/echo"))
    const { socket } = sockets[0]!
    await socket.receive("x".repeat(17))
    expect(socket.closed?.code).toBe(4009)
    expect(socket.sent).toEqual([])
  })

  test("closes slow sockets instead of queueing without limit", async () => {
    await toNeon(app()).fetch(handshake("/echo"))
    const { socket } = sockets[0]!
    socket.bufferedAmount = 32
    await socket.receive("hi")
    expect(socket.sent).toEqual([])
    expect(socket.closed?.code).toBe(4013)
  })

  test("publishes to other subscribers until they disconnect", async () => {
    const fn = toNeon(app())
    for (let i = 0; i < 3; i++) await fn.fetch(handshake("/room"))
    const [a, b, c] = sockets.map((s) => s.socket)
    for (const { socket } of sockets) socket.open()
    c!.close(1000)
    await a!.receive("hello")
    expect([a!.sent, b!.sent, c!.sent]).toEqual([[], ["hello"], []])
  })
})

test("restores the native Response that `neon dev` replaces", async () => {
  const Native = globalThis.Response
  const Replaced = class extends Native {}
  globalThis.Response = Replaced as typeof Response
  try {
    const fn = toNeon(new Hyper().get("/", () => new Native("raw")))
    const res = await fn.fetch(new Request("https://api.test/"))
    expect(await res.text()).toBe("raw")
  } finally {
    globalThis.Response = Native
  }
})

const node = Bun.which("node")

test.skipIf(node === null)("runs on Node, where Bun doesn't exist", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hyper-neon-"))
  try {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "fixtures/node-app.ts")],
      target: "node",
      outdir: dir,
      naming: "app.mjs",
    })
    expect(built.success).toBe(true)
    await Bun.write(join(dir, "data.json"), '{"from":"disk"}')
    const proc = Bun.spawn([node!, join(dir, "app.mjs"), join(dir, "data.json")], {
      stderr: "pipe",
    })
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    if ((await proc.exited) !== 0) throw new Error(err)
    const r = JSON.parse(out.trim().split("\n").at(-1)!)

    expect(r.bunBefore).toBe("undefined")
    expect(r.text.body).toBe("OK")
    expect(r.ip.body).toBe('{"ip":"203.0.113.7"}')
    expect(r.equal.body).toBe('{"same":true,"other":false}')
    expect(r.cookie.body).toBe('{"was":"yes"}')
    expect(r.cookie.headers["set-cookie"]).toBe("seen=1; Path=/; HttpOnly; SameSite=Lax")
    expect(r.file.body).toBe('{"from":"disk"}')
    expect(r.file.headers["content-type"]).toStartWith("application/json")
    expect(r.missing.status).toBe(500)
    expect(r.notModified.status).toBe(304)
    expect(r.timing.headers["server-timing"]).toContain("total;dur=")
    expect(r.idem[1].headers["idempotent-replayed"]).toBe("true")
    expect(r.idem[1].body).toBe(r.idem[0].body)
    expect(r.limit.map((l: { status: number }) => l.status)).toEqual([200, 429])
    expect(r.session.map((s: { body: string }) => s.body)).toEqual(['{"n":1}', '{"n":2}'])
    expect(r.forged.body).toBe('{"n":1}')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
