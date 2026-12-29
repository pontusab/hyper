/**
 * @hyper/api-key — constant-time API key & Bearer token auth for Hyper.
 *
 * Extracts credentials from `Authorization: Bearer <key>` and/or custom
 * headers (default: `x-api-key`), validates against SHA-256 pre-hashed
 * static keys or an async `verify` callback (with optional TTL cache),
 * enforces prefixes and scopes, and attaches `ctx.apiKey`.
 */

import { createHash, timingSafeEqual } from "node:crypto"
import {
  type HyperErrorPayload,
  type Middleware,
  type TypedMiddleware,
  type TypedResponse,
  isThenable,
  tagMiddleware,
} from "@hyper/core"

export interface ApiKeyInfo {
  readonly id: string
  readonly name?: string
  readonly scopes?: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface ApiKeyConfig {
  /**
   * Static allowed keys: either a list of plaintext keys or a map of
   * `key -> ApiKeyInfo` metadata. Pre-hashed with SHA-256 at boot.
   */
  readonly keys?: readonly string[] | Readonly<Record<string, ApiKeyInfo>>
  /** Dynamic verification callback (e.g. database or Redis lookup). */
  readonly verify?: (
    key: string,
    req: Request,
  ) => ApiKeyInfo | boolean | null | undefined | Promise<ApiKeyInfo | boolean | null | undefined>
  /** Header names checked for the API key. Default: `["x-api-key"]`. */
  readonly headers?: readonly string[]
  /** Accept `Authorization: Bearer <key>`. Default: true. */
  readonly bearer?: boolean
  /**
   * Optional query parameter name (e.g. `"api_key"`). Disabled by default
   * because URLs often end up in proxy/access logs.
   */
  readonly queryParam?: string
  /** Require keys to start with a specific prefix (e.g. `"sk_live_"`). */
  readonly prefix?: string
  /** Required scopes that the verified key must carry (`403` if missing). */
  readonly scopes?: readonly string[]
  /** Optional in-memory TTL cache (ms) for dynamic `verify` results (keyed by SHA-256). */
  readonly cacheTtlMs?: number
  /** Maximum cached entries when `cacheTtlMs` is enabled. Default: 1000. */
  readonly cacheMaxEntries?: number
  /** Realm for `WWW-Authenticate` challenge header. Default: `"api"`. */
  readonly realm?: string
}

declare module "@hyper/core" {
  interface AppContext {
    readonly apiKey?: ApiKeyInfo
  }
}

interface StaticEntry {
  readonly digest: Buffer
  readonly info: ApiKeyInfo
}

interface CachedEntry {
  readonly info: ApiKeyInfo
  readonly expiresAt: number
}

function sha256Buf(input: string): Buffer {
  return createHash("sha256").update(input, "utf8").digest()
}

function extractBearer(req: Request): string | null {
  const h = req.headers.get("authorization")
  if (!h || h.length <= 7 || h.charCodeAt(6) !== 32) return null
  if (
    (h.charCodeAt(0) | 32) !== 98 /* b */ ||
    (h.charCodeAt(1) | 32) !== 101 /* e */ ||
    (h.charCodeAt(2) | 32) !== 97 /* a */ ||
    (h.charCodeAt(3) | 32) !== 114 /* r */ ||
    (h.charCodeAt(4) | 32) !== 101 /* e */ ||
    (h.charCodeAt(5) | 32) !== 114 /* r */
  ) {
    return null
  }
  const sp = h.indexOf(" ", 7)
  return sp === -1 ? h.slice(7) : h.slice(7, sp)
}

function extractQueryParam(rawUrl: string, param: string): string | null {
  const qIdx = rawUrl.indexOf("?")
  if (qIdx === -1) return null
  const params = new URLSearchParams(rawUrl.slice(qIdx + 1))
  const v = params.get(param)
  return v && v.length > 0 ? v : null
}

function hasAllScopes(
  granted: readonly string[] | undefined,
  required: readonly string[],
): boolean {
  if (!granted || granted.length === 0) return false
  for (let i = 0; i < required.length; i++) {
    if (!granted.includes(required[i]!)) return false
  }
  return true
}

function normalizeVerifyResult(res: ApiKeyInfo | boolean | null | undefined): ApiKeyInfo | null {
  if (!res) return null
  if (res === true) return { id: "verified" }
  return typeof res === "object" ? res : { id: "verified" }
}

export function apiKey(
  config: ApiKeyConfig & { readonly scopes: readonly string[] },
): TypedMiddleware<
  | TypedResponse<401, HyperErrorPayload<401, "missing_api_key" | "invalid_api_key">>
  | TypedResponse<403, HyperErrorPayload<403, "insufficient_scope">>,
  { readonly apiKey: ApiKeyInfo }
>
export function apiKey(
  config: ApiKeyConfig,
): TypedMiddleware<
  TypedResponse<401, HyperErrorPayload<401, "missing_api_key" | "invalid_api_key">>,
  { readonly apiKey: ApiKeyInfo }
>
export function apiKey(
  config: ApiKeyConfig,
): TypedMiddleware<
  | TypedResponse<401, HyperErrorPayload<401, "missing_api_key" | "invalid_api_key">>
  | TypedResponse<403, HyperErrorPayload<403, "insufficient_scope">>,
  { readonly apiKey: ApiKeyInfo }
> {
  if (config.keys === undefined && config.verify === undefined) {
    throw new Error(
      "@hyper/api-key: supply either `keys` or `verify`. " +
        "Why: apiKey() cannot authenticate requests without a key source. " +
        "Fix: pass a static `keys` array/map or a `verify(key, req)` callback.",
    )
  }

  const staticKeys = Array.isArray(config.keys) ? config.keys : Object.keys(config.keys ?? {})
  if (staticKeys.some((k) => typeof k !== "string" || k.trim() === "")) {
    throw new Error(
      "@hyper/api-key: `keys` contains an empty key. " +
        "Why: this usually means an environment variable isn't set. " +
        "Fix: set the variable, or leave the entry out.",
    )
  }

  const headerNames = (config.headers ?? ["x-api-key"]).map((h) => h.toLowerCase())
  const allowBearer = config.bearer ?? true
  const queryParam = config.queryParam
  const prefix = config.prefix
  const requiredScopes = config.scopes && config.scopes.length > 0 ? config.scopes : null
  const verify = config.verify
  const cacheTtlMs = config.cacheTtlMs ?? 0
  const cacheMaxEntries = config.cacheMaxEntries ?? 1000
  const realm = (config.realm ?? "api").replace(/["\r\n]/g, "")

  const unauthInit: ResponseInit = {
    status: 401,
    headers: new Headers({
      "content-type": "application/json",
      "www-authenticate": `Bearer realm="${realm}"`,
    }),
  }
  const forbiddenInit: ResponseInit = {
    status: 403,
    headers: new Headers({ "content-type": "application/json" }),
  }

  const unauthorized = (code: string): Response =>
    new Response(`{"error":"unauthorized","code":${JSON.stringify(code)}}`, unauthInit)
  const forbidden = (): Response =>
    new Response('{"error":"forbidden","code":"insufficient_scope"}', forbiddenInit)

  // Pre-hash static keys into a digest map for O(1) constant-time lookup.
  let staticMap: Map<string, StaticEntry> | null = null
  if (config.keys !== undefined) {
    staticMap = new Map()
    if (Array.isArray(config.keys)) {
      for (let i = 0; i < config.keys.length; i++) {
        const raw = config.keys[i]!
        const digest = sha256Buf(raw)
        staticMap.set(digest.toString("hex"), { digest, info: { id: `key_${i}` } })
      }
    } else {
      for (const [raw, info] of Object.entries(config.keys)) {
        const digest = sha256Buf(raw)
        staticMap.set(digest.toString("hex"), { digest, info })
      }
    }
  }

  const cache = cacheTtlMs > 0 && cacheMaxEntries > 0 ? new Map<string, CachedEntry>() : null

  const extract = (req: Request): string | null => {
    if (allowBearer) {
      const b = extractBearer(req)
      if (b !== null && b.length > 0) return b
    }
    for (let i = 0; i < headerNames.length; i++) {
      const v = req.headers.get(headerNames[i]!)
      if (v !== null && v.length > 0) return v.trim()
    }
    if (queryParam !== undefined) {
      return extractQueryParam(req.url, queryParam)
    }
    return null
  }

  const finish = (
    info: ApiKeyInfo | null,
    ctx: object,
    next: () => ReturnType<Middleware>,
  ): ReturnType<Middleware> => {
    if (info === null) return unauthorized("invalid_api_key")
    if (requiredScopes !== null && !hasAllScopes(info.scopes, requiredScopes)) {
      return forbidden()
    }
    ;(ctx as { apiKey?: ApiKeyInfo }).apiKey = info
    return next()
  }

  const writeCache = (hex: string, info: ApiKeyInfo): void => {
    if (cache === null || cacheMaxEntries <= 0) return
    if (cache.size >= cacheMaxEntries) {
      const firstKey = cache.keys().next().value
      if (firstKey !== undefined) cache.delete(firstKey)
    }
    cache.set(hex, { info, expiresAt: Date.now() + cacheTtlMs })
  }

  const mw: Middleware = ({ ctx, req, next }) => {
    const key = extract(req)
    if (key === null) return unauthorized("missing_api_key")
    if (prefix !== undefined && !key.startsWith(prefix)) {
      return unauthorized("invalid_api_key")
    }

    let digestHex: string | null = null
    if (staticMap !== null) {
      const digest = sha256Buf(key)
      digestHex = digest.toString("hex")
      const hit = staticMap.get(digestHex)
      if (hit !== undefined && timingSafeEqual(digest, hit.digest)) {
        return finish(hit.info, ctx, next)
      }
    }

    if (verify === undefined) return unauthorized("invalid_api_key")

    if (cache !== null) {
      if (digestHex === null) digestHex = sha256Buf(key).toString("hex")
      const cached = cache.get(digestHex)
      if (cached !== undefined) {
        if (cached.expiresAt > Date.now()) {
          return finish(cached.info, ctx, next)
        }
        cache.delete(digestHex)
      }
    }

    const res = verify(key, req)
    if (isThenable(res)) {
      const hex = digestHex
      return res.then((val) => {
        const info = normalizeVerifyResult(val)
        if (hex !== null && info !== null) writeCache(hex, info)
        return finish(info, ctx, next)
      })
    }

    const info = normalizeVerifyResult(res)
    if (digestHex !== null && info !== null) writeCache(digestHex, info)
    return finish(info, ctx, next)
  }
  return tagMiddleware(mw, "@hyper/api-key")
}
