/**
 * Runs Hyper's `.ws()` handler on the standard `WebSocket` that Neon Functions hands out.
 */

import type { HyperApp } from "@hyper/core"
import type { upgradeWebSocket } from "@neon/functions"

export type NeonSocket = ReturnType<typeof upgradeWebSocket>["socket"]
export type SocketHandler = NonNullable<HyperApp["websocket"]>
type ServerSocket = Parameters<NonNullable<SocketHandler["message"]>>[0]
type Message = string | Uint8Array<ArrayBuffer>

const OPEN = 1
const DEFAULT_LIMIT_BYTES = 1024 * 1024

/** Sockets by topic. Only covers this isolate. */
export type Topics = Map<string, Set<PeerSocket>>

const byteLength = (message: Message): number =>
  typeof message === "string" ? Buffer.byteLength(message) : message.byteLength

/** Neon only sends 1000 and 3000-4999, so protocol codes move up: 1009 becomes 4009. */
function allowedCloseCode(code: number): number {
  return code === 1000 || code >= 3000 ? code : code + 3000
}

/** The parts of Bun's `ServerWebSocket` that can be built on a standard socket. */
class PeerSocket {
  readonly data: unknown
  readonly #socket: NeonSocket
  readonly #topics: Topics
  readonly #joined = new Set<string>()
  readonly #maxQueued: number
  readonly #closeWhenFull: boolean

  constructor(socket: NeonSocket, data: unknown, handler: SocketHandler, topics: Topics) {
    this.data = data
    this.#socket = socket
    this.#topics = topics
    this.#maxQueued = handler.backpressureLimit ?? DEFAULT_LIMIT_BYTES
    this.#closeWhenFull = handler.closeOnBackpressureLimit ?? true
  }

  get readyState(): number {
    return this.#socket.readyState
  }
  get subscriptions(): string[] {
    return [...this.#joined]
  }

  /** Returns the bytes sent, or `0` when the message was dropped, like Bun. */
  send(message: Message): number {
    if (this.#socket.readyState !== OPEN) return 0
    const size = byteLength(message)
    if (this.#socket.bufferedAmount + size > this.#maxQueued && this.#socket.bufferedAmount > 0) {
      if (this.#closeWhenFull) this.close(1013, "Too slow")
      return 0
    }
    this.#socket.send(message)
    return size
  }
  sendText(message: string): number {
    return this.send(message)
  }
  sendBinary(message: Uint8Array<ArrayBuffer>): number {
    return this.send(message)
  }

  close(code = 1000, reason?: string): void {
    this.#socket.close(allowedCloseCode(code), reason)
  }
  terminate(): void {
    this.close()
  }

  subscribe(topic: string): void {
    this.#joined.add(topic)
    const members = this.#topics.get(topic)
    if (members) members.add(this)
    else this.#topics.set(topic, new Set([this]))
  }
  unsubscribe(topic: string): void {
    this.#joined.delete(topic)
    const members = this.#topics.get(topic)
    members?.delete(this)
    if (members?.size === 0) this.#topics.delete(topic)
  }
  isSubscribed(topic: string): boolean {
    return this.#joined.has(topic)
  }
  publish(topic: string, message: Message): number {
    let sent = 0
    for (const member of this.#topics.get(topic) ?? []) {
      if (member !== this) sent += member.send(message)
    }
    return sent
  }
  publishText(topic: string, message: string): number {
    return this.publish(topic, message)
  }
  publishBinary(topic: string, message: Uint8Array<ArrayBuffer>): number {
    return this.publish(topic, message)
  }
  cork<T>(fn: (ws: this) => T): T {
    return fn(this)
  }
}

/** Forward socket events to Hyper, enforcing the same message size limit as `Bun.serve`. */
export function connectSocket(
  socket: NeonSocket,
  data: unknown,
  handler: SocketHandler,
  topics: Topics,
): void {
  const peer = new PeerSocket(socket, data, handler, topics)
  const ws = peer as unknown as ServerSocket
  const maxBytes = handler.maxPayloadLength ?? DEFAULT_LIMIT_BYTES

  socket.binaryType = "arraybuffer"
  socket.addEventListener("open", () => void handler.open?.(ws))
  socket.addEventListener("message", ({ data: raw }) => {
    const message = typeof raw === "string" ? raw : Buffer.from(raw as ArrayBuffer)
    if (byteLength(message) > maxBytes) return peer.close(1009, "Message too big")
    void handler.message?.(ws, message)
  })
  socket.addEventListener("close", ({ code, reason }) => {
    for (const topic of peer.subscriptions) peer.unsubscribe(topic)
    void handler.close?.(ws, code, reason)
  })
}
