/**
 * Lazy Web Standard `Request` (`instanceof Request === true`) backed by Node's
 * `IncomingMessage` so routes that only inspect `req.url` and `req.method` avoid
 * allocating `Headers`, `AbortController`, or `ReadableStream`.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { Readable } from "node:stream"
import { REQUEST_SOCKET, type SocketIpSource } from "../http/client-ip.ts"

const BODYLESS_METHODS = new Set(["GET", "HEAD"])

function buildHeadersFromRaw(rawHeaders: readonly string[]): Headers {
  const headers = new Headers()
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const key = rawHeaders[i]!
    if (key.length === 0 || key.charCodeAt(0) === 58) continue // skip HTTP/2 pseudo-headers
    headers.append(key, rawHeaders[i + 1]!)
  }
  return headers
}

function copyToUint8Array(buf: Buffer): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(buf.byteLength)
  copy.set(buf)
  return copy
}

function readIncomingBuffer(incoming: IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let first: Buffer | null = null
    let chunks: Buffer[] | null = null
    let total = 0

    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
      total += buf.byteLength
      if (first === null) first = buf
      else if (chunks === null) chunks = [first, buf]
      else chunks.push(buf)
    }
    const cleanup = (): void => {
      incoming.off("data", onData)
      incoming.off("end", onEnd)
      incoming.off("error", onError)
      incoming.off("aborted", onAborted)
    }
    const onEnd = (): void => {
      cleanup()
      resolve(
        first === null ? Buffer.alloc(0) : chunks === null ? first : Buffer.concat(chunks, total),
      )
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const onAborted = (): void => {
      cleanup()
      reject(new DOMException("The request body stream was aborted.", "AbortError"))
    }

    incoming.on("data", onData)
    incoming.once("end", onEnd)
    incoming.once("error", onError)
    incoming.once("aborted", onAborted)
  })
}

interface LazyNodeRequestState {
  headers: Headers | null
  signal: AbortSignal | null
  body: ReadableStream<Uint8Array> | null | undefined
  bodyUsed: boolean
  native: Request | null
}

class NodeIncomingRequest {
  readonly #incoming: IncomingMessage
  readonly #nodeRes: ServerResponse
  readonly url: string
  readonly method: string
  readonly [REQUEST_SOCKET]: SocketIpSource | null
  #lazy: LazyNodeRequestState | null = null

  constructor(incoming: IncomingMessage, nodeRes: ServerResponse, url: string, method: string) {
    this.#incoming = incoming
    this.#nodeRes = nodeRes
    this.url = url
    this.method = method
    this[REQUEST_SOCKET] = incoming.socket ?? null
  }

  #ensureLazy(): LazyNodeRequestState {
    return (this.#lazy ??= {
      headers: null,
      signal: null,
      body: undefined,
      bodyUsed: false,
      native: null,
    })
  }

  get headers(): Headers {
    const s = this.#ensureLazy()
    return (s.headers ??= buildHeadersFromRaw(this.#incoming.rawHeaders))
  }

  get signal(): AbortSignal {
    const s = this.#ensureLazy()
    if (s.signal === null) {
      const controller = new AbortController()
      s.signal = controller.signal
      if (this.#nodeRes.destroyed && !this.#nodeRes.writableFinished) {
        controller.abort()
      } else {
        this.#nodeRes.once("close", () => {
          if (!this.#nodeRes.writableFinished) controller.abort()
        })
      }
    }
    return s.signal
  }

  get bodyUsed(): boolean {
    const s = this.#lazy
    if (s === null) return false
    return s.native !== null ? s.native.bodyUsed : s.bodyUsed
  }

  get body(): ReadableStream<Uint8Array> | null {
    const s = this.#ensureLazy()
    if (s.native !== null) return s.native.body
    if (s.body !== undefined) return s.body
    if (BODYLESS_METHODS.has(this.method)) {
      s.body = null
      return null
    }
    s.body = Readable.toWeb(this.#incoming) as unknown as ReadableStream<Uint8Array>
    return s.body
  }

  get cache(): RequestCache {
    return "default"
  }
  get credentials(): RequestCredentials {
    return "same-origin"
  }
  get destination(): RequestDestination {
    return ""
  }
  get integrity(): string {
    return ""
  }
  get keepalive(): boolean {
    return false
  }
  get mode(): RequestMode {
    return "cors"
  }
  get redirect(): RequestRedirect {
    return "follow"
  }
  get referrer(): string {
    return "about:client"
  }
  get referrerPolicy(): ReferrerPolicy {
    return ""
  }
  get duplex(): "half" {
    return "half"
  }
  get isHistoryNavigation(): boolean {
    return false
  }
  get isReloadNavigation(): boolean {
    return false
  }

  #consumeRawBuffer(): Promise<Buffer> {
    const s = this.#ensureLazy()
    if (s.native !== null) return s.native.arrayBuffer().then((ab) => Buffer.from(ab))
    if (s.bodyUsed) return Promise.reject(new TypeError("Body has already been consumed."))
    s.bodyUsed = true
    if (BODYLESS_METHODS.has(this.method)) return Promise.resolve(Buffer.alloc(0))
    return readIncomingBuffer(this.#incoming)
  }

  #materializeNative(): Request {
    const s = this.#ensureLazy()
    if (s.native !== null) return s.native
    const body = this.body
    const init: RequestInit & { duplex?: "half" } = {
      method: this.method,
      headers: this.headers,
      signal: this.signal,
    }
    if (body !== null) {
      init.body = body
      init.duplex = "half"
    }
    s.native = new Request(this.url, init)
    return s.native
  }

  text(): Promise<string> {
    return this.#consumeRawBuffer().then((buf) => buf.toString("utf8"))
  }

  json(): Promise<unknown> {
    return this.#consumeRawBuffer().then((buf) => JSON.parse(buf.toString("utf8")) as unknown)
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return this.#consumeRawBuffer().then(
      (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
    )
  }

  bytes(): Promise<Uint8Array<ArrayBuffer>> {
    return this.#consumeRawBuffer().then(copyToUint8Array)
  }

  blob(): Promise<Blob> {
    return this.#consumeRawBuffer().then(
      (buf) => new Blob([copyToUint8Array(buf)], { type: this.headers.get("content-type") ?? "" }),
    )
  }

  formData(): Promise<FormData> {
    return this.#materializeNative().formData()
  }

  clone(): Request {
    return this.#materializeNative().clone()
  }
}

let requestProtoLinked = false

/** Lazily link `NodeIncomingRequest.prototype` to `Request.prototype` (once per process). */
export function ensureNodeRequestProto(): void {
  if (requestProtoLinked) return
  requestProtoLinked = true
  Object.setPrototypeOf(NodeIncomingRequest.prototype, Request.prototype)
}

/** Construct a lazy `Request` backed by Node's `IncomingMessage`. */
export function createNodeRequest(
  incoming: IncomingMessage,
  nodeRes: ServerResponse,
  url: string,
  method: string,
): Request {
  return new NodeIncomingRequest(incoming, nodeRes, url, method) as unknown as Request
}
