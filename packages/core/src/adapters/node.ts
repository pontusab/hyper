/**
 * First-class Node.js HTTP/HTTPS adapter (`@hyper/core/node`) targeting latest stable Node (v22–26+).
 *
 * - Lazy Web Standard `Request` wrapper (`instanceof Request === true`) with zero `Headers` or
 *   `ReadableStream` allocation on routes that do not access headers or bodies.
 * - Synchronous zero-stream `ServerResponse` flushing with exact `Content-Length` for Hyper
 *   text/JSON responses, plus backpressure-aware streaming and immediate SSE `flushHeaders()`.
 * - Socket-level `clientIp()` binding (`incoming.socket.remoteAddress`, fail-closed),
 *   `app.ready()` startup boot, graceful `SIGTERM`/`SIGINT` draining, and `Symbol.asyncDispose`.
 */

import {
  type Server as HttpServer,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
  createServer as createHttpServer,
} from "node:http"
import {
  type Server as HttpsServer,
  type ServerOptions as HttpsServerOptions,
  createServer as createHttpsServer,
} from "node:https"
import type { AddressInfo } from "node:net"
import { Readable } from "node:stream"
import { setClientIpSocket } from "../http/client-ip.ts"
import { readNodeRawBody } from "../platform/raw-body.ts"
import { disposeApp } from "../runtime/app.ts"
import { isThenable } from "../schema/standard.ts"
import { type AppLike, resolveApp } from "../types.ts"

export interface NodeListenerOptions {
  /** Fallback `Host` header when an HTTP/1.0 client omits it. Default: `"localhost"`. */
  readonly defaultHost?: string
  /** Force `"http"` or `"https"` URL scheme instead of detecting from TLS socket state. */
  readonly scheme?: "http" | "https"
}

export interface NodeTlsOptions {
  readonly key: HttpsServerOptions["key"]
  readonly cert: HttpsServerOptions["cert"]
  readonly ca?: HttpsServerOptions["ca"]
  readonly passphrase?: string
}

export interface NodeServeOptions extends NodeListenerOptions {
  /** TCP port to bind (`0` chooses an ephemeral port). Default: `3000`. */
  readonly port?: number
  /** Bind address. Default: `"127.0.0.1"`. */
  readonly hostname?: string
  /** `"eager"` awaits `app.ready()` before listening; `"lazy"` boots on first request. Default: `"eager"`. */
  readonly startup?: "eager" | "lazy"
  /** Optional TLS credentials; starts an `https.Server` when provided. */
  readonly tls?: NodeTlsOptions
  /** External abort signal that triggers graceful shutdown. */
  readonly signal?: AbortSignal
  /** Register `SIGTERM`/`SIGINT` graceful shutdown handlers. Default: `true`. */
  readonly shutdownSignals?: boolean
  /** Maximum milliseconds to wait for in-flight requests and `defer()` tasks on close. Default: `10_000`. */
  readonly drainTimeoutMs?: number
  /** HTTP keep-alive idle timeout in milliseconds. Default: `5_000`. */
  readonly keepAliveTimeoutMs?: number
  /** Maximum milliseconds to wait for complete request headers. Default: `60_000`. */
  readonly headersTimeoutMs?: number
  /** Maximum total request duration in milliseconds (`0` disables). Default: `30_000`. */
  readonly requestTimeoutMs?: number
  /** Cap requests served per keep-alive socket (`0` = unlimited). */
  readonly maxRequestsPerSocket?: number
  /** Disable Nagle's algorithm (`TCP_NODELAY`) for lowest latency. Default: `true`. */
  readonly noDelay?: boolean
}

export interface NodeHyperServer extends AsyncDisposable {
  readonly server: HttpServer | HttpsServer
  readonly port: number
  readonly hostname: string
  readonly url: string
  close(drain?: boolean, drainLimitMs?: number): Promise<void>
}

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

function readIncomingBuffer(incoming: IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let first: Buffer | null = null
    let chunks: Buffer[] | null = null
    let total = 0

    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
      total += buf.byteLength
      if (first === null) {
        first = buf
      } else if (chunks === null) {
        chunks = [first, buf]
      } else {
        chunks.push(buf)
      }
    }
    const onEnd = (): void => {
      cleanup()
      if (first === null) resolve(Buffer.alloc(0))
      else if (chunks === null) resolve(first)
      else resolve(Buffer.concat(chunks, total))
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const onAborted = (): void => {
      cleanup()
      reject(new DOMException("The request body stream was aborted.", "AbortError"))
    }
    const cleanup = (): void => {
      incoming.off("data", onData)
      incoming.off("end", onEnd)
      incoming.off("error", onError)
      incoming.off("aborted", onAborted)
    }

    incoming.on("data", onData)
    incoming.once("end", onEnd)
    incoming.once("error", onError)
    incoming.once("aborted", onAborted)
  })
}

/**
 * Lazy Web Standard `Request` backed by Node's `IncomingMessage`.
 *
 * Avoids `new Request()`, `new Headers()`, and `Readable.toWeb()` allocations on the
 * hot path whenever a route only inspects `req.url` and `req.method`, while maintaining
 * `req instanceof Request === true` and full Web Standards method parity on demand.
 */
class NodeIncomingRequest {
  readonly #incoming: IncomingMessage
  readonly #nodeRes: ServerResponse
  readonly #url: string
  readonly #method: string
  #headers: Headers | null = null
  #signal: AbortSignal | null = null
  #body: ReadableStream<Uint8Array> | null | undefined = undefined
  #bodyUsed = false
  #native: Request | null = null

  constructor(incoming: IncomingMessage, nodeRes: ServerResponse, url: string, method: string) {
    this.#incoming = incoming
    this.#nodeRes = nodeRes
    this.#url = url
    this.#method = method
  }

  get url(): string {
    return this.#url
  }

  get method(): string {
    return this.#method
  }

  get headers(): Headers {
    return (this.#headers ??= buildHeadersFromRaw(this.#incoming.rawHeaders))
  }

  get signal(): AbortSignal {
    if (this.#signal === null) {
      const controller = new AbortController()
      this.#signal = controller.signal
      if (this.#nodeRes.destroyed && !this.#nodeRes.writableFinished) {
        controller.abort()
      } else {
        this.#nodeRes.once("close", () => {
          if (!this.#nodeRes.writableFinished) controller.abort()
        })
      }
    }
    return this.#signal
  }

  get bodyUsed(): boolean {
    return this.#native !== null ? this.#native.bodyUsed : this.#bodyUsed
  }

  get body(): ReadableStream<Uint8Array> | null {
    if (this.#native !== null) return this.#native.body
    if (this.#body !== undefined) return this.#body
    if (BODYLESS_METHODS.has(this.#method)) {
      this.#body = null
      return null
    }
    this.#body = Readable.toWeb(this.#incoming) as unknown as ReadableStream<Uint8Array>
    return this.#body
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

  #consumeRawBuffer(): Promise<Buffer> {
    if (this.#native !== null) {
      return this.#native.arrayBuffer().then((ab) => Buffer.from(ab))
    }
    if (this.#bodyUsed) {
      return Promise.reject(new TypeError("Body has already been consumed."))
    }
    this.#bodyUsed = true
    if (BODYLESS_METHODS.has(this.#method)) return Promise.resolve(Buffer.alloc(0))
    return readIncomingBuffer(this.#incoming)
  }

  #materializeNative(): Request {
    if (this.#native !== null) return this.#native
    const body = this.body
    const init: RequestInit & { duplex?: "half" } = {
      method: this.#method,
      headers: this.headers,
      signal: this.signal,
    }
    if (body !== null) {
      init.body = body
      init.duplex = "half"
    }
    this.#native = new Request(this.#url, init)
    return this.#native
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
    return this.#consumeRawBuffer().then((buf) => {
      const copy = new Uint8Array(buf.byteLength)
      copy.set(buf)
      return copy
    })
  }

  blob(): Promise<Blob> {
    return this.#consumeRawBuffer().then((buf) => {
      const copy = new Uint8Array(buf.byteLength)
      copy.set(buf)
      return new Blob([copy], {
        type: this.headers.get("content-type") ?? "",
      })
    })
  }

  formData(): Promise<FormData> {
    return this.#materializeNative().formData()
  }

  clone(): Request {
    return this.#materializeNative().clone()
  }
}

let requestProtoLinked = false
function ensureRequestProto(): void {
  if (requestProtoLinked) return
  requestProtoLinked = true
  Object.setPrototypeOf(NodeIncomingRequest.prototype, Request.prototype)
}

function collectFlatHeaders(headers: Headers): {
  readonly list: string[]
  readonly hasContentLength: boolean
  readonly isEventStream: boolean
} {
  const list: string[] = []
  let hasContentLength = false
  let isEventStream = false
  headers.forEach((value, key) => {
    if (key === "server" || key === "set-cookie") return
    if (key === "content-length") hasContentLength = true
    else if (key === "content-type" && value.startsWith("text/event-stream")) isEventStream = true
    list.push(key, value)
  })
  if (headers.has("set-cookie")) {
    const cookies = headers.getSetCookie()
    for (let i = 0; i < cookies.length; i++) {
      list.push("set-cookie", cookies[i]!)
    }
  }
  return { list, hasContentLength, isEventStream }
}

function writeNodeResponse(res: Response, nodeRes: ServerResponse, isHead: boolean): void {
  if (nodeRes.destroyed || nodeRes.writableEnded) {
    if (res.body !== null && !res.bodyUsed) void res.body.cancel().catch(() => {})
    return
  }

  const { list, hasContentLength, isEventStream } = collectFlatHeaders(res.headers)
  const raw = !isHead ? readNodeRawBody(res) : undefined

  if (raw !== undefined) {
    if (!hasContentLength) list.push("content-length", String(Buffer.byteLength(raw)))
    nodeRes.writeHead(res.status, list)
    nodeRes.end(raw)
    return
  }

  if (isHead || res.body === null) {
    if (isHead && res.body !== null && !res.bodyUsed) void res.body.cancel().catch(() => {})
    nodeRes.writeHead(res.status, list)
    nodeRes.end()
    return
  }

  void streamResponseBody(res, nodeRes, list, isEventStream)
}

async function streamResponseBody(
  res: Response,
  nodeRes: ServerResponse,
  flatHeaders: string[],
  isEventStream: boolean,
): Promise<void> {
  const body = res.body
  if (body === null) {
    nodeRes.writeHead(res.status, flatHeaders)
    nodeRes.end()
    return
  }

  const reader = body.getReader()
  let closed = false
  const onClose = (): void => {
    closed = true
    void reader.cancel().catch(() => {})
  }
  nodeRes.once("close", onClose)

  try {
    nodeRes.writeHead(res.status, flatHeaders)
    if (isEventStream) nodeRes.flushHeaders()

    while (!closed) {
      const { done, value } = await reader.read()
      if (done || closed) break
      if (value === undefined || value.byteLength === 0) continue
      if (!nodeRes.write(value)) {
        await waitForDrain(nodeRes)
      }
    }
    if (!closed && !nodeRes.writableEnded) nodeRes.end()
  } catch {
    if (!nodeRes.destroyed) nodeRes.destroy()
  } finally {
    nodeRes.off("close", onClose)
    try {
      reader.releaseLock()
    } catch {
      // reader already released/cancelled
    }
  }
}

function waitForDrain(nodeRes: ServerResponse): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      nodeRes.off("drain", done)
      nodeRes.off("close", done)
      nodeRes.off("error", done)
      resolve()
    }
    nodeRes.once("drain", done)
    nodeRes.once("close", done)
    nodeRes.once("error", done)
  })
}

function handleUnhandledFetchError(err: unknown, nodeRes: ServerResponse): void {
  console.error("hyper: unhandled node adapter error", err)
  if (nodeRes.destroyed || nodeRes.writableEnded) return
  if (!nodeRes.headersSent) {
    nodeRes.writeHead(500, ["content-type", "text/plain; charset=utf-8", "content-length", "21"])
    nodeRes.end("Internal Server Error")
  } else {
    nodeRes.destroy()
  }
}

/**
 * Create a Node.js `http.RequestListener` from any `Hyper` or `HyperApp` instance.
 * Plugs directly into `node:http`, `node:https`, or custom Node servers.
 */
export function createNodeListener(
  target: AppLike,
  opts: NodeListenerOptions = {},
): RequestListener {
  ensureRequestProto()
  const resolved = resolveApp(target)
  const fetchFn = resolved.fetch
  const fallbackHost = opts.defaultHost ?? "localhost"
  const forcedScheme = opts.scheme

  return (incoming: IncomingMessage, nodeRes: ServerResponse): void => {
    const rawPath = incoming.url ?? "/"
    const method = incoming.method ?? "GET"
    let url: string
    if (rawPath.startsWith("http://") || rawPath.startsWith("https://")) {
      url = rawPath
    } else {
      const scheme =
        forcedScheme ??
        ((incoming.socket as { readonly encrypted?: boolean } | null)?.encrypted ? "https" : "http")
      const host = incoming.headers.host ?? fallbackHost
      url =
        rawPath.charCodeAt(0) === 47
          ? `${scheme}://${host}${rawPath}`
          : `${scheme}://${host}/${rawPath}`
    }

    const req = new NodeIncomingRequest(incoming, nodeRes, url, method) as unknown as Request
    if (incoming.socket) setClientIpSocket(req, incoming.socket)

    const isHead = method === "HEAD"
    try {
      const out = fetchFn(req)
      if (isThenable<Response>(out)) {
        out.then(
          (res) => writeNodeResponse(res, nodeRes, isHead),
          (err) => handleUnhandledFetchError(err, nodeRes),
        )
      } else {
        writeNodeResponse(out, nodeRes, isHead)
      }
    } catch (err) {
      handleUnhandledFetchError(err, nodeRes)
    }
  }
}

/**
 * Start a high-performance Node.js HTTP/HTTPS server for a `Hyper` or `HyperApp` instance,
 * with eager startup boot, real socket `clientIp()`, graceful draining, and `Symbol.asyncDispose`.
 */
export async function serveNode(
  target: AppLike,
  opts: NodeServeOptions = {},
): Promise<NodeHyperServer> {
  const resolved = resolveApp(target)
  const port = opts.port ?? 3000
  const hostname = opts.hostname ?? "127.0.0.1"
  const startup = opts.startup ?? "eager"
  const drainTimeoutMs = opts.drainTimeoutMs ?? 10_000
  const isTls = opts.tls !== undefined

  if (startup === "eager") await resolved.ready()

  const listener = createNodeListener(resolved, {
    defaultHost: opts.defaultHost ?? `${hostname}:${port}`,
    scheme: opts.scheme ?? (isTls ? "https" : "http"),
  })

  const noDelay = opts.noDelay !== false
  const server: HttpServer | HttpsServer = isTls
    ? createHttpsServer(
        {
          key: opts.tls!.key,
          cert: opts.tls!.cert,
          ...(opts.tls!.ca !== undefined && { ca: opts.tls!.ca }),
          ...(opts.tls!.passphrase !== undefined && { passphrase: opts.tls!.passphrase }),
          noDelay,
          keepAlive: true,
        },
        listener,
      )
    : createHttpServer({ noDelay, keepAlive: true }, listener)

  server.keepAliveTimeout = opts.keepAliveTimeoutMs ?? 5_000
  server.headersTimeout = opts.headersTimeoutMs ?? 60_000
  server.requestTimeout = opts.requestTimeoutMs ?? 30_000
  if (opts.maxRequestsPerSocket !== undefined) {
    server.maxRequestsPerSocket = opts.maxRequestsPerSocket
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening)
      reject(err)
    }
    const onListening = (): void => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, hostname)
  })

  const addr = server.address() as AddressInfo | null
  const boundPort = addr?.port ?? port
  const boundHost = addr?.address ?? hostname
  const formattedHost = boundHost.includes(":") ? `[${boundHost}]` : boundHost
  const url = `${isTls ? "https" : "http"}://${formattedHost}:${boundPort}`

  let closePromise: Promise<void> | null = null
  const close = (drain = true, drainLimitMs = drainTimeoutMs): Promise<void> => {
    if (closePromise !== null) return closePromise
    closePromise = (async () => {
      detachSignals()
      const closeServer = new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve()
          return
        }
        server.close(() => resolve())
        if (!drain) server.closeAllConnections()
        else server.closeIdleConnections()
      })
      if (drain && drainLimitMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            closeServer,
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                server.closeAllConnections()
                resolve()
              }, drainLimitMs)
            }),
          ])
        } finally {
          clearTimeout(timer)
        }
      } else {
        await closeServer
      }
      await disposeApp(resolved, drain, drainLimitMs)
    })()
    return closePromise
  }

  const onSignal = (): void => {
    void close(true, drainTimeoutMs)
  }
  const registerSignals = opts.shutdownSignals !== false
  if (registerSignals) {
    process.once("SIGTERM", onSignal)
    process.once("SIGINT", onSignal)
  }
  if (opts.signal) {
    if (opts.signal.aborted) void close(true, drainTimeoutMs)
    else opts.signal.addEventListener("abort", onSignal, { once: true })
  }
  const detachSignals = (): void => {
    if (registerSignals) {
      process.off("SIGTERM", onSignal)
      process.off("SIGINT", onSignal)
    }
    opts.signal?.removeEventListener("abort", onSignal)
  }

  return {
    server,
    port: boundPort,
    hostname: boundHost,
    url,
    close,
    [Symbol.asyncDispose]: () => close(true, drainTimeoutMs),
  }
}

export interface NodeAdapter {
  readonly serve: (target: AppLike, opts?: NodeServeOptions) => Promise<NodeHyperServer>
  readonly createListener: (target: AppLike, opts?: NodeListenerOptions) => RequestListener
}

export const node: NodeAdapter = {
  serve: serveNode,
  createListener: createNodeListener,
}
