/**
 * Node.js HTTP/HTTPS adapter (`@hyper/core/node`) targeting latest stable Node (v22–26+).
 *
 * - Pairs lazy `NodeIncomingRequest` with synchronous `NodeFastResponse` flushing,
 *   exact `Content-Length`, backpressure-aware streaming, and immediate SSE `flushHeaders()`.
 * - Socket-level `clientIp()`, eager `app.ready()` boot, graceful draining, and `Symbol.asyncDispose`.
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
import {
  NodeFastResponse,
  type NodeFlatHeaders,
  readNodeFastWrite,
  readNodeRawBody,
} from "../platform/node-response.ts"
import { utf8ByteLength } from "../platform/node.ts"
import { disposeApp } from "../runtime/app.ts"
import { isThenable } from "../schema/standard.ts"
import { type AppLike, resolveApp } from "../types.ts"
import { createNodeRequest, ensureNodeRequestProto } from "./node-request.ts"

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
    for (const cookie of headers.getSetCookie()) list.push("set-cookie", cookie)
  }
  return { list, hasContentLength, isEventStream }
}

function endWithBody(nodeRes: ServerResponse, body: string, isHead: boolean): void {
  if (isHead) nodeRes.end()
  else nodeRes.end(body)
}

function writeFlatBody(
  status: number,
  body: string,
  flat: NodeFlatHeaders,
  nodeRes: ServerResponse,
  isHead: boolean,
): void {
  const ct = flat.singleContentType
  if (ct !== null) {
    nodeRes.writeHead(status, {
      "content-type": ct,
      "content-length": utf8ByteLength(body),
    })
    endWithBody(nodeRes, body, isHead)
    return
  }
  const rec = flat.record
  if (rec !== null) {
    nodeRes.writeHead(
      status,
      flat.hasContentLength ? rec : { ...rec, "content-length": utf8ByteLength(body) },
    )
    endWithBody(nodeRes, body, isHead)
    return
  }
  const list = flat.hasContentLength
    ? flat.list
    : [...flat.list, "content-length", String(utf8ByteLength(body))]
  nodeRes.writeHead(status, list as string[])
  endWithBody(nodeRes, body, isHead)
}

function writeNodeResponse(res: Response, nodeRes: ServerResponse, isHead: boolean): void {
  if (nodeRes.destroyed || nodeRes.writableEnded) {
    if (!(res instanceof NodeFastResponse) && res.body !== null && !res.bodyUsed) {
      void res.body.cancel().catch(() => {})
    }
    return
  }

  const fast = readNodeFastWrite(res)
  if (fast !== undefined) {
    writeFlatBody(fast.status, fast.body, fast.flat, nodeRes, isHead)
    return
  }

  const raw = readNodeRawBody(res)
  const { list, hasContentLength, isEventStream } = collectFlatHeaders(res.headers)

  if (raw !== undefined) {
    const out = hasContentLength ? list : [...list, "content-length", String(utf8ByteLength(raw))]
    nodeRes.writeHead(res.status, out)
    endWithBody(nodeRes, raw, isHead)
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
      if (!nodeRes.write(value)) await waitForDrain(nodeRes)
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

function isSafeHost(host: string): boolean {
  const len = host.length
  if (len === 0 || len > 255) return false
  for (let i = 0; i < len; i++) {
    const c = host.charCodeAt(i)
    if (
      (c >= 48 && c <= 57) || // 0-9
      (c >= 97 && c <= 122) || // a-z
      (c >= 65 && c <= 90) || // A-Z
      c === 46 || // .
      c === 45 || // -
      c === 58 || // :
      c === 91 || // [
      c === 93 // ]
    ) {
      continue
    }
    return false
  }
  return true
}

function requestPrefix(incoming: IncomingMessage, forcedPrefix: string | null): string {
  if (forcedPrefix !== null) return forcedPrefix
  return (incoming.socket as { readonly encrypted?: boolean } | null)?.encrypted
    ? "https://"
    : "http://"
}

function buildRequestUrl(
  incoming: IncomingMessage,
  rawPath: string,
  forcedPrefix: string | null,
  fallbackHost: string,
): string | null {
  const rawHost = incoming.headers.host
  if (rawHost !== undefined && !isSafeHost(rawHost)) return null
  if (rawPath.charCodeAt(0) === 47) {
    return `${requestPrefix(incoming, forcedPrefix)}${rawHost ?? fallbackHost}${rawPath}`
  }
  if (rawPath.startsWith("http://") || rawPath.startsWith("https://")) return rawPath
  return `${requestPrefix(incoming, forcedPrefix)}${rawHost ?? fallbackHost}/${rawPath}`
}

/**
 * Create a Node.js `http.RequestListener` from any `Hyper` or `HyperApp` instance.
 * Plugs directly into `node:http`, `node:https`, or custom Node servers.
 */
export function createNodeListener(
  target: AppLike,
  opts: NodeListenerOptions = {},
): RequestListener {
  ensureNodeRequestProto()
  const fetchFn = resolveApp(target).fetch
  const fallbackHost = opts.defaultHost ?? "localhost"
  const forcedPrefix = opts.scheme !== undefined ? `${opts.scheme}://` : null

  return (incoming: IncomingMessage, nodeRes: ServerResponse): void => {
    const rawPath = incoming.url ?? "/"
    const method = incoming.method ?? "GET"
    const url = buildRequestUrl(incoming, rawPath, forcedPrefix, fallbackHost)
    if (url === null) {
      nodeRes.writeHead(400, ["content-type", "text/plain; charset=utf-8", "content-length", "11"])
      nodeRes.end("Bad Request")
      return
    }
    const req = createNodeRequest(incoming, nodeRes, url, method)
    const isHead = method === "HEAD"

    try {
      const out = fetchFn(req)
      if (out instanceof NodeFastResponse) {
        if (!nodeRes.destroyed && !nodeRes.writableEnded) {
          const fast = out.readFastWrite()
          if (fast !== undefined) {
            writeFlatBody(fast.status, fast.body, fast.flat, nodeRes, isHead)
            return
          }
        }
        writeNodeResponse(out as unknown as Response, nodeRes, isHead)
      } else if (isThenable<Response>(out)) {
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
 * Start a Node.js HTTP/HTTPS server for a `Hyper` or `HyperApp` instance,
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
  const registerSignals = opts.shutdownSignals !== false
  const onSignal = (): void => {
    void close(true, drainTimeoutMs)
  }
  const detachSignals = (): void => {
    if (registerSignals) {
      process.off("SIGTERM", onSignal)
      process.off("SIGINT", onSignal)
    }
    opts.signal?.removeEventListener("abort", onSignal)
  }

  const close = (drain = true, drainLimitMs = drainTimeoutMs): Promise<void> => {
    if (closePromise !== null) return closePromise
    const deadline = drain && drainLimitMs > 0 ? Date.now() + drainLimitMs : undefined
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
      const remaining = deadline !== undefined ? Math.max(0, deadline - Date.now()) : drainLimitMs
      await disposeApp(resolved, drain, remaining)
    })()
    return closePromise
  }

  if (registerSignals) {
    process.once("SIGTERM", onSignal)
    process.once("SIGINT", onSignal)
  }
  if (opts.signal) {
    if (opts.signal.aborted) void close(true, drainTimeoutMs)
    else opts.signal.addEventListener("abort", onSignal, { once: true })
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
