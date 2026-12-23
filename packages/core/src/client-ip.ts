/**
 * The caller's IP address, taken from the TCP socket unless you opt in to a
 * proxy header. Any client can send `X-Forwarded-For`, so reading it by default
 * would let callers pick the address that rate limits and IP filters see.
 */

/** The part of `Bun.Server` this module needs. */
export interface RequestIpServer {
  requestIP(req: Request): { readonly address: string } | null
}

export interface ClientIpOptions {
  /**
   * How many reverse proxies you run in front of the app. Each one appends the
   * address it saw to `X-Forwarded-For`, so the caller is this many entries from
   * the right. Entries further left are supplied by the caller. Default: 0, which
   * ignores the header.
   */
  readonly trustedProxies?: number
  /**
   * A single-address header your edge always overwrites, such as
   * `cf-connecting-ip`. Only safe when the app can't be reached except through
   * that edge. Takes precedence over `trustedProxies`.
   */
  readonly trustedHeader?: string
}

// `requestIP` resolves requests from any server in the process, so the latest one is enough.
export let currentIpServer: RequestIpServer | null = null
const assigned = new WeakMap<Request, string>()

/** Remember the server that delivered a request. Ignores other runtimes' second argument. */
export function trackServer(server: unknown): void {
  if (server === currentIpServer || server === null || typeof server !== "object") return
  if (typeof (server as Partial<RequestIpServer>).requestIP === "function") {
    currentIpServer = server as RequestIpServer
  }
}

/**
 * Set the socket address reported for a `Request` you built yourself: a test, or
 * an in-process call made on behalf of another request.
 */
export function setClientIp(req: Request, ip: string): void {
  assigned.set(req, ip)
}

/** The caller's IP, or `null` when unknown (a `Request` that didn't arrive over a socket). */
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
  const ip = assigned.get(req) ?? currentIpServer?.requestIP(req)?.address
  return ip ? normalizeIp(ip) : null
}

/** Dual-stack sockets report IPv4 peers as `::ffff:1.2.3.4`. */
function normalizeIp(ip: string): string {
  const lower = ip.toLowerCase()
  return lower.startsWith("::ffff:") && lower.includes(".") ? lower.slice(7) : lower
}
