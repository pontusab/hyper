/**
 * WebSockets on Cloudflare Workers: the `server` that `.ws()` routes upgrade with, and a socket with
 * the parts of Bun's `ServerWebSocket` that Workers can offer.
 */

import type { WebSocketHandler } from "bun"
import type { UpgradeServer, WsSocket, WsSocketData } from "../http/ws.ts"

/** Cloudflare's server-side socket. Its types conflict with Bun's, so only what's used is declared. */
interface CloudflareSocket extends WebSocket {
  accept(): void
}
declare const WebSocketPair: new () => { 0: CloudflareSocket; 1: CloudflareSocket }

/** Sockets per topic. Shared by the requests that one Durable Object handles. */
export type Topics = Map<string, Set<WorkersSocket>>

type Data = string | ArrayBufferLike | ArrayBufferView

export class WorkersSocket {
  readonly data: WsSocketData
  readonly remoteAddress: string
  readonly #socket: CloudflareSocket
  readonly #topics: Topics

  constructor(socket: CloudflareSocket, data: WsSocketData, topics: Topics) {
    this.#socket = socket
    this.data = data
    this.#topics = topics
    this.remoteAddress = data.req.headers.get("cf-connecting-ip") ?? ""
  }

  get readyState(): number {
    return this.#socket.readyState
  }

  get subscriptions(): string[] {
    return [...this.#topics].filter(([, sockets]) => sockets.has(this)).map(([topic]) => topic)
  }

  /** Returns the bytes sent, or 0 when the socket is closed. */
  send(message: Data): number {
    if (this.readyState !== WebSocket.OPEN) return 0
    this.#socket.send(message as string)
    return typeof message === "string" ? Buffer.byteLength(message) : message.byteLength
  }

  sendText(message: string): number {
    return this.send(message)
  }

  sendBinary(message: ArrayBufferLike | ArrayBufferView): number {
    return this.send(message)
  }

  close(code?: number, reason?: string): void {
    this.#socket.close(code, reason)
  }

  terminate(): void {
    this.close(1011)
  }

  isSubscribed(topic: string): boolean {
    return this.#topics.get(topic)?.has(this) ?? false
  }

  subscribe(topic: string): boolean {
    const sockets = this.#topics.get(topic)
    if (sockets === undefined) this.#topics.set(topic, new Set([this]))
    else sockets.add(this)
    return true
  }

  unsubscribe(topic: string): boolean {
    const sockets = this.#topics.get(topic)
    if (!sockets?.delete(this)) return false
    if (sockets.size === 0) this.#topics.delete(topic)
    return true
  }

  /** Sends to the topic's other sockets, as on Bun. */
  publish(topic: string, message: Data): number {
    let sent = 0
    for (const socket of this.#topics.get(topic) ?? []) {
      if (socket !== this) sent += socket.send(message)
    }
    return sent
  }

  cork<T>(callback: (ws: this) => T): T {
    return callback(this)
  }
}

export interface Upgrade {
  readonly server: UpgradeServer
  /** The `101` response, once a route has upgraded the request. */
  readonly response: (routed: Response) => Response
}

export function createUpgrade(handler: WebSocketHandler<WsSocketData>, topics: Topics): Upgrade {
  let client: CloudflareSocket | undefined
  let headers: HeadersInit | undefined
  return {
    server: {
      upgrade(req, options) {
        if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return false
        const pair = new WebSocketPair()
        client = pair[0]
        headers = options?.headers
        connect(pair[1], options?.data as WsSocketData, handler, topics)
        return true
      },
    },
    response(routed) {
      if (client === undefined) return routed
      if (routed.ok) {
        return new Response(null, {
          status: 101,
          webSocket: client,
          ...(headers !== undefined && { headers }),
        } as ResponseInit)
      }
      // Something after the route refused the request.
      client.accept()
      client.close(1011)
      return routed
    },
  }
}

function connect(
  socket: CloudflareSocket,
  data: WsSocketData,
  handler: WebSocketHandler<WsSocketData>,
  topics: Topics,
): void {
  const ws = new WorkersSocket(socket, data, topics)
  const bunSocket = ws as unknown as WsSocket
  const limit = handler.maxPayloadLength ?? Number.POSITIVE_INFINITY
  socket.binaryType = "arraybuffer"
  socket.accept()

  socket.addEventListener("message", ({ data: message }: MessageEvent<string | ArrayBuffer>) => {
    const size = typeof message === "string" ? Buffer.byteLength(message) : message.byteLength
    if (size > limit) {
      ws.close(1009, "Message is too large")
      return
    }
    void handler.message?.(bunSocket, typeof message === "string" ? message : Buffer.from(message))
  })
  let closed = false
  const close = (code: number, reason: string): void => {
    if (closed) return
    closed = true
    for (const topic of ws.subscriptions) ws.unsubscribe(topic)
    void handler.close?.(bunSocket, code, reason)
  }
  socket.addEventListener("close", ({ code, reason }) => {
    // Without a reply, older compatibility dates leave the client waiting.
    if (socket.readyState === WebSocket.CLOSING) socket.close(code === 1005 ? 1000 : code, reason)
    close(code, reason)
  })
  socket.addEventListener("error", () => close(1006, ""))

  void handler.open?.(bunSocket)
}
