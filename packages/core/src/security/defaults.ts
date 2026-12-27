/**
 * Secure-by-default HTTP baseline: response headers, HSTS, method-override guard,
 * body limits, prototype-pollution protection, and JSON nesting depth bounds.
 */

import { HyperError } from "./error.ts"

/** Security settings enforced on every `app()` unless explicitly opted out. */
export interface SecurityDefaults {
  /**
   * Emit baseline security response headers (`nosniff`, frame-deny, COOP/CORP,
   * permissions-policy) plus HSTS on HTTPS. Default: `false` — enable with
   * `security: { headers: true }`, or `STRICT_SECURITY` for the full bundle.
   */
  readonly headers: boolean
  /** Default body size limit in bytes. Default: `1_048_576` (1 MiB). */
  readonly bodyLimitBytes: number
  /** Reject JSON keys that touch prototypes (`__proto__`, `constructor`, `prototype`). Default: `true`. */
  readonly rejectProtoKeys: boolean
  /** Maximum JSON nesting depth (`0` disables). Default: `64`. */
  readonly maxJsonDepth: number
  /** Suppress `Server` header on responses. Always `false`. */
  readonly serverHeader: false
  /** Reject `X-HTTP-Method-Override`, `X-Method-Override`, `X-HTTP-Method`, and `_method` with 400. Default: `false` (on in `STRICT_SECURITY`). */
  readonly rejectMethodOverride: boolean
  /** Hard per-request timeout in ms (`0` disables, falling back to Bun's idle timeout). Default: `0` (`30_000` in `STRICT_SECURITY`). */
  readonly requestTimeoutMs: number
  /**
   * `NODE_ENV` value that enables HSTS on HTTPS requests (`false` disables).
   * Default: `"production"`. Only consulted when `headers` is `true`.
   */
  readonly hstsEnv: string | false
}

/** Default 1 MiB body size limit. */
export const DEFAULT_BODY_LIMIT_BYTES: number = 1_048_576

/** Default maximum JSON nesting depth. */
export const DEFAULT_MAX_JSON_DEPTH: number = 64

/** Baseline response headers applied when `security.headers` is enabled. */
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

/**
 * Baseline enforced on every `app()`. Body-boundary guards (1 MiB body limit,
 * prototype-pollution key rejection, JSON nesting depth cap 64, and `server`
 * header suppression) are always on; per-request response headers, HSTS,
 * method-override checks, and hard handler timeouts are opt-in via
 * `STRICT_SECURITY` (matching frameworks like Elysia out of the box).
 */
export const DEFAULT_SECURITY: SecurityDefaults = {
  headers: false,
  bodyLimitBytes: DEFAULT_BODY_LIMIT_BYTES,
  rejectProtoKeys: true,
  maxJsonDepth: DEFAULT_MAX_JSON_DEPTH,
  serverHeader: false,
  rejectMethodOverride: false,
  requestTimeoutMs: 0,
  hstsEnv: "production",
} satisfies SecurityDefaults

/**
 * Full hardened baseline: `DEFAULT_SECURITY` plus response security headers,
 * HSTS on HTTPS in production, HTTP method-override rejection, and a 30 s
 * per-request handler timeout.
 *
 * ```ts
 * new Hyper({ security: STRICT_SECURITY })
 * ```
 */
export const STRICT_SECURITY: SecurityDefaults = {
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
 * @deprecated `DEFAULT_SECURITY` now uses the zero-overhead fast path by default.
 */
export const MINIMAL_SECURITY: SecurityDefaults = DEFAULT_SECURITY

/** Check the three standard HTTP verb-override headers without allocating. */
export function findMethodOverrideHeader(headers: Headers): string | null {
  if (headers.has("x-http-method-override")) return "x-http-method-override"
  if (headers.has("x-method-override")) return "x-method-override"
  if (headers.has("x-http-method")) return "x-http-method"
  return null
}

const DEFAULT_HEADER_ENTRIES: readonly (readonly [string, string])[] =
  /* @__PURE__ */ Object.entries(DEFAULT_RESPONSE_HEADERS)

/** Default Strict-Transport-Security value emitted over HTTPS in production. */
export const HSTS_HEADER_VALUE = "max-age=15552000; includeSubDomains"

/** Mutate `res.headers` in place when mutable, cloning only on immutable `Response` instances. */
export function withMutableHeaders(res: Response, write: (headers: Headers) => void): Response {
  try {
    write(res.headers)
    return res
  } catch {
    const headers = new Headers(res.headers)
    write(headers)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
}

function writeHeaderOverrides(headers: Headers, overrides: Readonly<Record<string, string>>): void {
  for (const k in overrides) {
    if (!Object.hasOwn(overrides, k)) continue
    const key = k.toLowerCase()
    if (key === "server") continue
    const v = overrides[k]
    if (v !== undefined) headers.set(key, v)
  }
}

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
    headers.set("strict-transport-security", HSTS_HEADER_VALUE)
  }
  headers.delete("server")
  if (overrides) writeHeaderOverrides(headers, overrides)
}

export function applyDefaultHeadersDirect(
  res: Response,
  https: boolean,
  emitHsts: boolean | undefined,
  overrides: Readonly<Record<string, string>> | undefined,
): Response {
  return withMutableHeaders(res, (h) => writeDefaultHeaders(h, https, emitHsts, overrides))
}

/**
 * Remove a `server` header without allocating when the response has none.
 * Runs even when `security.headers` is off, so Hyper never advertises itself.
 */
export function stripServerHeader(res: Response): Response {
  if (!res.headers.has("server")) return res
  return withMutableHeaders(res, (h) => h.delete("server"))
}

/**
 * Strip `server` and apply route header overrides (`Deprecation`, `Sunset`, etc.),
 * cloning only if the response's `Headers` are immutable.
 */
export function applyHeaderOverrides(
  res: Response,
  overrides: Readonly<Record<string, string>>,
): Response {
  return withMutableHeaders(res, (h) => {
    h.delete("server")
    writeHeaderOverrides(h, overrides)
  })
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
  if (path !== undefined) {
    throwProtoKey(value, path)
    return
  }
  if (hasProtoKey(value)) throwProtoKey(value, [])
}

function hasProtoKey(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      if (item !== null && typeof item === "object" && hasProtoKey(item)) return true
    }
    return false
  }
  const obj = value as Record<string, unknown>
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue
    if (isForbiddenJsonKey(key)) return true
    const child = obj[key]
    if (child !== null && typeof child === "object" && hasProtoKey(child)) return true
  }
  return false
}

function throwProtoKey(value: unknown, path: string[]): void {
  if (value === null || typeof value !== "object") return
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      if (item === null || typeof item !== "object") continue
      path.push(String(i))
      throwProtoKey(item, path)
      path.pop()
    }
    return
  }
  const obj = value as Record<string, unknown>
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue
    if (isForbiddenJsonKey(key)) throw new PrototypePollutionError(key, path.slice())
    const child = obj[key]
    if (child === null || typeof child !== "object") continue
    path.push(key)
    throwProtoKey(child, path)
    path.pop()
  }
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
  if (res === "proto_key") throwProtoKey(value, [])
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
    if (!Object.hasOwn(obj, key)) continue
    const child = obj[key]
    if (child !== null && typeof child === "object" && exceedsDepth(child, next)) return true
  }
  return false
}
