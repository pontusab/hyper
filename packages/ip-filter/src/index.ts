/**
 * @hyper/ip-filter — pre-compiled IPv4/IPv6 CIDR allowlist & denylist.
 *
 * Compiles all IP and CIDR rules at boot into 32-bit unsigned masks (IPv4)
 * and 128-bit BigInt masks (IPv6, normalizing IPv4-mapped `::ffff:a.b.c.d`
 * transparently) for nanosecond bitwise matching with zero regexes on the
 * hot path.
 */

import {
  type ClientIpOptions,
  type HyperPlugin,
  type Middleware,
  clientIp,
  tagMiddleware,
} from "@hyper/core"

/**
 * Checks the socket address by default. Behind a proxy, set `trustedProxies` or
 * `trustedHeader`; no proxy header is read otherwise, because any client can send one.
 */
export interface IpFilterConfig extends ClientIpOptions {
  /** Allowlist of IPs or CIDRs (e.g. `"10.0.0.0/8"`, `"::1"`). If set, unmatched IPs are denied. */
  readonly allow?: readonly string[]
  /** Denylist of IPs or CIDRs. Always evaluated before `allow`. */
  readonly deny?: readonly string[]
  /**
   * Allow requests whose caller IP cannot be determined to bypass a `deny` list.
   *
   * Default: `false` (fail closed so callers cannot evade a denylist when IP resolution
   * is misconfigured or `app.fetch()` is called without a server socket). Only set `true`
   * if unknown-IP requests are expected and safe to allow. An `allow` list always denies
   * unknown IPs regardless of this setting.
   */
  readonly allowUnknownIp?: boolean
  /** Custom client IP extractor. Replaces the lookup above. */
  readonly getIp?: (req: Request) => string | null
  /** Custom response returned for blocked IPs. Default: `403 Forbidden` JSON. */
  readonly onDenied?: (req: Request, ip: string | null) => Response
}

interface V4Rule {
  readonly net: number
  readonly mask: number
}

interface V6Rule {
  readonly net: bigint
  readonly mask: bigint
}

export interface CompiledIpMatcher {
  match(ip: string): boolean
}

const V4_MAP_PREFIX = 0xffffn << 32n
const V6_ALL_ONES = (1n << 128n) - 1n

function parseIpv4(raw: string): number | null {
  let out = 0
  let octet = 0
  let digits = 0
  let dots = 0

  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i)
    if (c >= 48 && c <= 57) {
      octet = octet * 10 + (c - 48)
      if (octet > 255) return null
      digits += 1
    } else if (c === 46 /* '.' */) {
      if (digits === 0 || dots === 3) return null
      out = ((out << 8) | octet) >>> 0
      octet = 0
      digits = 0
      dots += 1
    } else {
      return null
    }
  }
  if (dots !== 3 || digits === 0) return null
  return ((out << 8) | octet) >>> 0
}

function parseIpv6(raw: string): bigint | null {
  let s = raw
  // Strip bracketed IPv6 or zone index (`%eth0`).
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1)
  const zone = s.indexOf("%")
  if (zone !== -1) s = s.slice(0, zone)

  // Handle embedded dotted IPv4 tail (e.g. `::ffff:127.0.0.1`).
  const lastColon = s.lastIndexOf(":")
  if (lastColon !== -1 && s.indexOf(".", lastColon) !== -1) {
    const v4 = parseIpv4(s.slice(lastColon + 1))
    if (v4 === null) return null
    const hi = (v4 >>> 16).toString(16)
    const lo = (v4 & 0xffff).toString(16)
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const dbl = s.indexOf("::")
  if (dbl !== -1 && s.indexOf("::", dbl + 2) !== -1) return null

  const leftStr = dbl === -1 ? s : s.slice(0, dbl)
  const rightStr = dbl === -1 ? "" : s.slice(dbl + 2)
  const left = leftStr === "" ? [] : leftStr.split(":")
  const right = rightStr === "" ? [] : rightStr.split(":")

  const total = left.length + right.length
  if (dbl === -1 ? total !== 8 : total > 7) return null

  const groups: number[] = []
  for (let i = 0; i < left.length; i++) {
    const g = parseHexGroup(left[i]!)
    if (g === null) return null
    groups.push(g)
  }
  if (dbl !== -1) {
    const missing = 8 - total
    for (let i = 0; i < missing; i++) groups.push(0)
  }
  for (let i = 0; i < right.length; i++) {
    const g = parseHexGroup(right[i]!)
    if (g === null) return null
    groups.push(g)
  }

  let acc = 0n
  for (let i = 0; i < 8; i++) {
    acc = (acc << 16n) | BigInt(groups[i]!)
  }
  return acc
}

function parseHexGroup(part: string): number | null {
  if (part.length === 0 || part.length > 4) return null
  let val = 0
  for (let i = 0; i < part.length; i++) {
    const c = part.charCodeAt(i)
    let digit: number
    if (c >= 48 && c <= 57) digit = c - 48
    else if (c >= 65 && c <= 70) digit = c - 55
    else if (c >= 97 && c <= 102) digit = c - 87
    else return null
    val = (val << 4) | digit
  }
  return val
}

function parseIpNormalized(
  raw: string,
):
  | { readonly kind: 4; readonly value: number }
  | { readonly kind: 6; readonly value: bigint }
  | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (!trimmed.includes(":")) {
    const v4 = parseIpv4(trimmed)
    return v4 === null ? null : { kind: 4, value: v4 }
  }
  const v6 = parseIpv6(trimmed)
  if (v6 === null) return null
  // Normalize IPv4-mapped IPv6 (`::ffff:0:0/96`) to IPv4 for unified matching.
  if (v6 >> 32n === 0xffffn) {
    return { kind: 4, value: Number(v6 & 0xffffffffn) }
  }
  return { kind: 6, value: v6 }
}

/**
 * Compile an array of IPv4/IPv6 addresses and CIDRs into a fast numeric matcher.
 */
export function compileIpMatcher(rules: readonly string[]): CompiledIpMatcher {
  const v4Rules: V4Rule[] = []
  const v6Rules: V6Rule[] = []
  let matchAll = false

  for (let i = 0; i < rules.length; i++) {
    const raw = rules[i]!.trim()
    if (raw === "*") {
      matchAll = true
      continue
    }
    const slash = raw.indexOf("/")
    const addr = slash === -1 ? raw : raw.slice(0, slash)
    const prefixStr = slash === -1 ? null : raw.slice(slash + 1)
    // `Number("")` is 0, so "10.0.0.0/" would otherwise match every address.
    if (prefixStr !== null && !/^\d{1,3}$/.test(prefixStr)) {
      throw new Error(
        `@hyper/ip-filter: invalid CIDR prefix in "${raw}". Fix: write a number after the slash, such as "10.0.0.0/8".`,
      )
    }

    const parsed = parseIpNormalized(addr)
    if (parsed === null) {
      throw new Error(
        `@hyper/ip-filter: invalid IP or CIDR rule "${raw}". ` +
          'Fix: provide valid IPv4/IPv6 addresses or CIDRs (e.g. "10.0.0.0/8", "::1").',
      )
    }

    if (parsed.kind === 4) {
      // `::ffff:10.0.0.0/104` is 10.0.0.0/8 written as IPv6.
      const offset = addr.includes(":") ? 96 : 0
      const bits = prefixStr === null ? 32 : Number(prefixStr) - offset
      if (!Number.isInteger(bits) || bits < 0 || bits > 32) {
        throw new Error(
          `@hyper/ip-filter: invalid IPv4 CIDR prefix "${raw}" (must be ${offset}..${offset + 32}).`,
        )
      }
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
      v4Rules.push({ net: (parsed.value & mask) >>> 0, mask })
    } else {
      const bits = prefixStr === null ? 128 : Number(prefixStr)
      if (!Number.isInteger(bits) || bits < 0 || bits > 128) {
        throw new Error(`@hyper/ip-filter: invalid IPv6 CIDR prefix "${raw}" (must be 0..128).`)
      }
      const mask = bits === 0 ? 0n : (V6_ALL_ONES << BigInt(128 - bits)) & V6_ALL_ONES
      v6Rules.push({ net: parsed.value & mask, mask })
    }
  }

  return {
    match(ip: string): boolean {
      if (matchAll) return true
      const parsed = parseIpNormalized(ip)
      if (parsed === null) return false
      if (parsed.kind === 4) {
        const v = parsed.value
        for (let i = 0; i < v4Rules.length; i++) {
          const r = v4Rules[i]!
          if ((v & r.mask) >>> 0 === r.net) return true
        }
        // Also check IPv6 rules in case a rule was written explicitly as `::ffff:0:0/96`.
        if (v6Rules.length > 0) {
          const mapped = V4_MAP_PREFIX | BigInt(v)
          for (let i = 0; i < v6Rules.length; i++) {
            const r = v6Rules[i]!
            if ((mapped & r.mask) === r.net) return true
          }
        }
        return false
      }
      const v = parsed.value
      for (let i = 0; i < v6Rules.length; i++) {
        const r = v6Rules[i]!
        if ((v & r.mask) === r.net) return true
      }
      return false
    },
  }
}

let cachedForbiddenInit: ResponseInit | null = null

function getForbiddenInit(): ResponseInit {
  return (cachedForbiddenInit ??= {
    status: 403,
    headers: new Headers({ "content-type": "application/json" }),
  })
}

function createChecker(config: IpFilterConfig): (req: Request) => Response | undefined {
  const allowMatcher = config.allow ? compileIpMatcher(config.allow) : null
  const denyMatcher = config.deny ? compileIpMatcher(config.deny) : null
  const allowUnknownIp = config.allowUnknownIp ?? false
  const extractIp = config.getIp ?? ((req: Request) => clientIp(req, config))
  const onDenied =
    config.onDenied ??
    (() => new Response('{"error":"forbidden","code":"ip_denied"}', getForbiddenInit()))

  return (req: Request): Response | undefined => {
    const ip = extractIp(req)
    if (denyMatcher !== null) {
      if (ip === null) {
        if (!allowUnknownIp) return onDenied(req, ip)
      } else if (denyMatcher.match(ip)) {
        return onDenied(req, ip)
      }
    }
    if (allowMatcher !== null) {
      if (ip === null || !allowMatcher.match(ip)) {
        return onDenied(req, ip)
      }
    }
    return undefined
  }
}

/** Route/sub-app IP allowlist & denylist middleware. */
export function ipFilter(config: IpFilterConfig): Middleware {
  const check = createChecker(config)
  const mw: Middleware = ({ req, next }) => {
    const blocked = check(req)
    if (blocked !== undefined) return blocked
    return next()
  }
  return tagMiddleware(mw, "@hyper/ip-filter")
}

/** App-wide IP filter plugin running in `preRoute` before dynamic route matching. */
export function ipFilterPlugin(config: IpFilterConfig): HyperPlugin {
  const check = createChecker(config)
  return {
    name: "@hyper/ip-filter",
    request: {
      preRoute({ req }) {
        return check(req)
      },
    },
  }
}
