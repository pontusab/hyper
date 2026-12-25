/**
 * Secure-by-default HTTP baseline: response headers, HSTS, method-override guard,
 * body limits, prototype-pollution protection, and JSON nesting depth bounds.
 */

import { HyperError } from "./error.ts"

/** Security settings enforced on every `app()` unless explicitly opted out. */
export interface SecurityDefaults {
  /** Emit baseline security response headers. Default: `true`. */
  readonly headers: boolean
  /** Default body size limit in bytes. Default: `1_048_576` (1 MiB). */
  readonly bodyLimitBytes: number
  /** Reject JSON keys that touch prototypes (`__proto__`, `constructor`, `prototype`). Default: `true`. */
  readonly rejectProtoKeys: boolean
  /** Maximum JSON nesting depth (`0` disables). Default: `64`. */
  readonly maxJsonDepth: number
  /** Suppress `Server` header on responses. Always `false`. */
  readonly serverHeader: false
  /** Reject `X-HTTP-Method-Override`, `X-Method-Override`, `X-HTTP-Method`, and `_method` with 400. Default: `true`. */
  readonly rejectMethodOverride: boolean
  /** Hard per-request timeout in ms (`0` disables). Default: `30_000`. */
  readonly requestTimeoutMs: number
  /** `NODE_ENV` value that enables HSTS on HTTPS requests (`false` disables). Default: `"production"`. */
  readonly hstsEnv: string | false
}

/** Default 1 MiB body size limit. */
export const DEFAULT_BODY_LIMIT_BYTES: number = 1_048_576

/** Default maximum JSON nesting depth. */
export const DEFAULT_MAX_JSON_DEPTH: number = 64

/** Baseline response headers applied by default (HSTS is added conditionally on HTTPS in prod). */
export const DEFAULT_RESPONSE_HEADERS: Readonly<Record<string, string>> =
  /* @__PURE__ */ Object.freeze({
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  })

/** Response headers Hyper always strips. */
export const SUPPRESSED_HEADERS: readonly string[] = /* @__PURE__ */ Object.freeze(["server"])

// Concatenated at runtime so `bun compile --trim` does not treat literal "constructor"
// as a reachability edge into `Function` / `eval`.
export const CONSTRUCTOR_KEY: string = /* @__PURE__ */ "construct".concat("or")

/** JSON object keys rejected at the boundary to prevent prototype pollution. */
export const FORBIDDEN_JSON_KEYS: readonly string[] = /* @__PURE__ */ Object.freeze([
  "__proto__",
  CONSTRUCTOR_KEY,
  "prototype",
])

export const DEFAULT_SECURITY: SecurityDefaults = {
  headers: true,
  bodyLimitBytes: DEFAULT_BODY_LIMIT_BYTES,
  rejectProtoKeys: true,
  maxJsonDepth: DEFAULT_MAX_JSON_DEPTH,
  serverHeader: false,
  rejectMethodOverride: true,
  requestTimeoutMs: 30_000,
  hstsEnv: "production",
} satisfies SecurityDefaults

/**
 * Minimal security preset for reverse-proxied services or raw-throughput benchmarks
 * where an edge proxy owns security headers, timeouts, and method-override checks.
 */
export const MINIMAL_SECURITY: SecurityDefaults = {
  headers: false,
  bodyLimitBytes: DEFAULT_BODY_LIMIT_BYTES,
  rejectProtoKeys: true,
  maxJsonDepth: DEFAULT_MAX_JSON_DEPTH,
  serverHeader: false,
  rejectMethodOverride: false,
  requestTimeoutMs: 0,
  hstsEnv: false,
} satisfies SecurityDefaults

/** Check the three standard HTTP verb-override headers without allocating. */
export function findMethodOverrideHeader(headers: Headers): string | null {
  if (headers.has("x-http-method-override")) return "x-http-method-override"
  if (headers.has("x-method-override")) return "x-method-override"
  if (headers.has("x-http-method")) return "x-http-method"
  return null
}

const DEFAULT_HEADER_ENTRIES: readonly (readonly [string, string])[] =
  /* @__PURE__ */ Object.entries(DEFAULT_RESPONSE_HEADERS)

export function writeDefaultHeaders(
  headers: Headers,
  https: boolean,
  emitHsts: boolean | undefined,
  overrides: Readonly<Record<string, string>> | undefined,
): void {
  for (let i = 0; i < DEFAULT_HEADER_ENTRIES.length; i++) {
    const pair = DEFAULT_HEADER_ENTRIES[i]!
    if (!headers.has(pair[0])) headers.set(pair[0], pair[1])
  }
  if (https && emitHsts !== false && !headers.has("strict-transport-security")) {
    headers.set("strict-transport-security", "max-age=15552000; includeSubDomains")
  }
  headers.delete("server")
  if (overrides) {
    for (const k in overrides) {
      const v = overrides[k]
      if (v !== undefined) headers.set(k.toLowerCase(), v)
    }
  }
}

export function applyDefaultHeadersDirect(
  res: Response,
  https: boolean,
  emitHsts: boolean | undefined,
  overrides: Readonly<Record<string, string>> | undefined,
): Response {
  const resHeaders = res.headers
  try {
    writeDefaultHeaders(resHeaders, https, emitHsts, overrides)
    return res
  } catch {
    const headers = new Headers(resHeaders)
    writeDefaultHeaders(headers, https, emitHsts, overrides)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
}

/**
 * Apply baseline security headers to a `Response`, mutating in place when possible
 * and cloning only for immutable responses (e.g. `Response.redirect`).
 */
export function applyDefaultHeaders(
  res: Response,
  opts: {
    readonly https: boolean
    readonly overrides?: Readonly<Record<string, string>>
    readonly emitHsts?: boolean
  },
): Response {
  return applyDefaultHeadersDirect(res, opts.https, opts.emitHsts, opts.overrides)
}

/** Length-guarded check for forbidden prototype-chain keys. */
export function isForbiddenJsonKey(key: string): boolean {
  const len = key.length
  return len === 9
    ? key === "__proto__" || key === "prototype"
    : len === 11 && key === CONSTRUCTOR_KEY
}

/**
 * Deep-scan a parsed JSON value for prototype-pollution keys.
 * Allocates no path array on valid inputs; re-walks with path tracking only on violation.
 */
export function assertNoProtoKeys(value: unknown, path?: string[]): void {
  if (scanProtoKeys(value, path ?? null)) scanProtoKeys(value, [])
}

function scanProtoKeys(value: unknown, path: string[] | null): boolean {
  if (value === null || typeof value !== "object") return false
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      if (item === null || typeof item !== "object") continue
      if (path !== null) {
        path.push(String(i))
        scanProtoKeys(item, path)
        path.pop()
      } else if (scanProtoKeys(item, null)) {
        return true
      }
    }
    return false
  }
  const obj = value as Record<string, unknown>
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue
    if (isForbiddenJsonKey(key)) {
      if (path !== null) throw new PrototypePollutionError(key, path.slice())
      return true
    }
    const child = obj[key]
    if (child === null || typeof child !== "object") continue
    if (path !== null) {
      path.push(key)
      scanProtoKeys(child, path)
      path.pop()
    } else if (scanProtoKeys(child, null)) {
      return true
    }
  }
  return false
}

export class PrototypePollutionError extends Error {
  readonly key: string
  readonly path: readonly string[]

  constructor(key: string, path: readonly string[]) {
    super(`Refusing body containing dangerous key "${key}" at ${path.join(".") || "(root)"}`)
    this.name = "PrototypePollutionError"
    this.key = key
    this.path = path
  }
}

function jsonTooDeepError(maxDepth: number): HyperError {
  return new HyperError({
    status: 400,
    code: "json_too_deep",
    message: `JSON nesting exceeds the maximum depth of ${maxDepth}.`,
    why: "Deeply nested JSON payloads can exhaust the call stack or CPU.",
    fix: "Flatten the payload, or raise `security.maxJsonDepth` if deeper nesting is expected.",
  })
}

/** String-aware pre-parse scan rejecting JSON text nested deeper than `maxDepth`. */
export function assertJsonDepthText(text: string, maxDepth: number): void {
  if (maxDepth <= 0 || text.length <= maxDepth * 2) return
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (inString) {
      if (escaped) escaped = false
      else if (c === 92) escaped = true
      else if (c === 34) inString = false
      continue
    }
    if (c === 34) inString = true
    else if (c === 123 || c === 91) {
      if (++depth > maxDepth) throw jsonTooDeepError(maxDepth)
    } else if ((c === 125 || c === 93) && depth > 0) {
      depth--
    }
  }
}

/** Bounded-depth check for already-parsed JSON values. */
export function assertJsonDepth(value: unknown, maxDepth: number): void {
  if (maxDepth <= 0 || value === null || typeof value !== "object") return
  if (exceedsDepth(value, maxDepth)) throw jsonTooDeepError(maxDepth)
}

type JsonSafetyResult = "ok" | "too_deep" | "proto_key"

/** Single-pass depth + prototype-key validation for parsed JSON payloads. */
export function assertSafeJson(value: unknown, maxDepth: number, rejectProtoKeys: boolean): void {
  if (value === null || typeof value !== "object") return
  if (maxDepth <= 0) {
    if (rejectProtoKeys) assertNoProtoKeys(value)
    return
  }
  if (!rejectProtoKeys) {
    if (exceedsDepth(value, maxDepth)) throw jsonTooDeepError(maxDepth)
    return
  }
  const res = scanSafeJson(value, maxDepth)
  if (res === "too_deep") throw jsonTooDeepError(maxDepth)
  if (res === "proto_key") scanProtoKeys(value, [])
}

function scanSafeJson(value: unknown, remaining: number): JsonSafetyResult {
  if (value === null || typeof value !== "object") return "ok"
  if (remaining <= 0) return "too_deep"
  const next = remaining - 1
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      if (item !== null && typeof item === "object") {
        const r = scanSafeJson(item, next)
        if (r !== "ok") return r
      }
    }
    return "ok"
  }
  const obj = value as Record<string, unknown>
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue
    if (isForbiddenJsonKey(key)) return "proto_key"
    const child = obj[key]
    if (child !== null && typeof child === "object") {
      const r = scanSafeJson(child, next)
      if (r !== "ok") return r
    }
  }
  return "ok"
}

function exceedsDepth(value: unknown, remaining: number): boolean {
  if (value === null || typeof value !== "object") return false
  if (remaining <= 0) return true
  const next = remaining - 1
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      if (item !== null && typeof item === "object" && exceedsDepth(item, next)) return true
    }
    return false
  }
  const obj = value as Record<string, unknown>
  for (const key in obj) {
    const child = obj[key]
    if (child !== null && typeof child === "object" && exceedsDepth(child, next)) return true
  }
  return false
}
