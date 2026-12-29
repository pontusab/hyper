/**
 * Trusted caller IP resolution from the TCP socket (`server.requestIP`), never
 * trusting `X-Forwarded-For` unless `trustedProxies` or `trustedHeader` is configured.
 */

import { getRequestContextExtras } from "../runtime/request-extras.ts"

export interface RequestIpServer {
  requestIP(req: Request): { readonly address: string } | null
}

export interface ClientIpOptions {
  /** Number of reverse proxies in front of the app (`X-Forwarded-For` hops from right). Default: `0`. */
  readonly trustedProxies?: number
  /** Single-address header overwritten by your edge (e.g. `cf-connecting-ip`). Takes precedence over `trustedProxies`. */
  readonly trustedHeader?: string
}

export interface SocketIpSource {
  readonly remoteAddress?: string | undefined
}

// `requestIP` resolves requests from any server in the process, so tracking the active one suffices.
export let currentIpServer: RequestIpServer | null = null
let assigned: WeakMap<Request, string> | null = null

export const REQUEST_SOCKET: unique symbol = Symbol("hyper.request.socket")

interface RequestWithSocket extends Request {
  [REQUEST_SOCKET]?: SocketIpSource | null
}

/** Record the active `Bun.Server` instance; ignores non-Bun runtime arguments. */
export function trackServer(server: unknown): void {
  if (server === currentIpServer || server === null || typeof server !== "object") return
  if (typeof (server as Partial<RequestIpServer>).requestIP === "function") {
    currentIpServer = server as RequestIpServer
  }
}

/** Attach an explicit client IP to a synthetic `Request` (tests or in-process `invoke()`). */
export function setClientIp(req: Request, ip: string): void {
  ;(assigned ??= new WeakMap()).set(req, ip)
}

/** Return the normalized caller IP address, or `null` when unavailable. */
export function clientIp(req: Request, opts: ClientIpOptions = {}): string | null {
  if (opts.trustedHeader !== undefined) {
    const value = req.headers.get(opts.trustedHeader)?.trim()
    return value ? normalizeIp(value) : socketIp(req)
  }
  const hops = opts.trustedProxies ?? 0
  if (hops > 0) {
    const chain = req.headers.get("x-forwarded-for")?.split(",")
    const entry = chain?.[chain.length - hops]?.trim()
    if (entry) return normalizeIp(entry)
  }
  return socketIp(req)
}

function socketIp(req: Request): string | null {
  if (assigned !== null) {
    const ip = assigned.get(req)
    if (ip !== undefined) return normalizeIp(ip)
  }
  const trustedHeader = getRequestContextExtras(req)?.trustedIpHeader
  if (trustedHeader !== undefined) {
    const value = req.headers.get(trustedHeader)?.trim()
    if (value) return normalizeIp(value)
  }
  const boundSocket = (req as RequestWithSocket)[REQUEST_SOCKET]
  if (boundSocket != null && boundSocket.remoteAddress) {
    return normalizeIp(boundSocket.remoteAddress)
  }
  const ip = currentIpServer?.requestIP(req)?.address
  return ip ? normalizeIp(ip) : null
}

// Dual-stack sockets report IPv4 peers as `::ffff:1.2.3.4`.
function normalizeIp(ip: string): string {
  const lower = ip.toLowerCase()
  return lower.startsWith("::ffff:") && lower.includes(".") ? lower.slice(7) : lower
}
