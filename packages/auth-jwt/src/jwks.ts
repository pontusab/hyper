/**
 * Public keys from an auth provider's JWKS URL, for providers that rotate signing keys.
 *
 * Keys are cached. A token signed with an unknown key triggers a refetch, at most once per
 * cooldown, so made-up key IDs can't be used to flood the provider.
 */

import type { KeyObject } from "node:crypto"
import {
  type CompiledJwtVerifier,
  JwtError,
  type JwtHeader,
  type ParsedJwt,
  type PublicJwk,
  type VerifyOptions,
  allowedAlgorithms,
  checkClaims,
  checkPublicKeySignature,
  keySupports,
  parseJwt,
  toPublicKey,
} from "./jwt.ts"

export interface JwksOptions {
  /** The provider's key set, such as `https://example.com/.well-known/jwks.json`. */
  readonly jwksUrl: string
  /** How long to use fetched keys before checking for changes. Default: 10 minutes. */
  readonly jwksMaxAgeMs?: number
}

export type JwksVerifyOptions = Omit<VerifyOptions, "secret" | "publicKey"> & JwksOptions

type Verified = ReturnType<CompiledJwtVerifier["verify"]>

export interface JwksVerifier {
  /** Synchronous while the key is cached. */
  verify(token: string): Verified | Promise<Verified>
}

/** The key set couldn't be fetched, so tokens can't be judged either way. */
export class JwksUnavailableError extends Error {}

const DEFAULT_MAX_AGE_MS = 10 * 60_000
const UNKNOWN_KEY_COOLDOWN_MS = 30_000
const FAILURE_COOLDOWN_MS = 5_000
const FETCH_TIMEOUT_MS = 5_000

interface CachedKey {
  readonly kid: string | undefined
  readonly alg: string | undefined
  readonly key: KeyObject
}

export function compileJwksVerifier(options: JwksVerifyOptions): JwksVerifier {
  const url = checkUrl(options.jwksUrl)
  const allowed = allowedAlgorithms(options.algorithms, "public")
  const maxAge = options.jwksMaxAgeMs ?? DEFAULT_MAX_AGE_MS

  let keys: readonly CachedKey[] = []
  let fetchedAt = Number.NEGATIVE_INFINITY
  let unknownKeyCooldownUntil = Number.NEGATIVE_INFINITY
  let failureCooldownUntil = Number.NEGATIVE_INFINITY
  let inFlight: Promise<void> | null = null

  const refresh = (): Promise<void> => {
    inFlight ??= fetchKeys(url)
      .then(
        (fresh) => {
          keys = fresh
          fetchedAt = performance.now()
          unknownKeyCooldownUntil = fetchedAt + UNKNOWN_KEY_COOLDOWN_MS
          failureCooldownUntil = Number.NEGATIVE_INFINITY
        },
        (e) => {
          failureCooldownUntil = performance.now() + FAILURE_COOLDOWN_MS
          console.error(`@hyper/auth-jwt: couldn't fetch keys from ${url.origin}:`, e)
        },
      )
      .finally(() => {
        inFlight = null
      })
    return inFlight
  }

  const finish = (jwt: ParsedJwt, key: KeyObject): Verified => {
    checkPublicKeySignature(jwt, key)
    return { header: jwt.header, payload: checkClaims(jwt.rawPayload, options) }
  }

  return {
    verify(token) {
      const jwt = parseJwt(token, allowed)
      const now = performance.now()
      const cached = findKey(keys, jwt.header)
      const fresh = now - fetchedAt < maxAge
      if (cached !== null && (fresh || now < failureCooldownUntil)) {
        return finish(jwt, cached)
      }
      const blocked = now < failureCooldownUntil || (fresh && now < unknownKeyCooldownUntil)
      if (blocked && inFlight === null) {
        return finish(jwt, requireKey(keys, jwt.header))
      }
      return refresh().then(() => finish(jwt, requireKey(keys, jwt.header)))
    },
  }
}

function requireKey(keys: readonly CachedKey[], header: JwtHeader): KeyObject {
  if (keys.length === 0) throw new JwksUnavailableError("no signing keys available")
  const key = findKey(keys, header)
  if (key === null) throw new JwtError("unknown_key", "no matching signing key")
  return key
}

function findKey(keys: readonly CachedKey[], header: JwtHeader): KeyObject | null {
  const usable = keys.filter(
    (k) => (k.alg === undefined || k.alg === header.alg) && keySupports(k.key, header.alg),
  )
  if (header.kid !== undefined) return usable.find((k) => k.kid === header.kid)?.key ?? null
  // Without a key ID there must be only one candidate.
  return usable.length === 1 ? usable[0]!.key : null
}

async function fetchKeys(url: URL): Promise<CachedKey[]> {
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = (await res.json()) as { keys?: unknown }
  if (!Array.isArray(body?.keys)) throw new Error("the response has no `keys` array")
  const out = (body.keys as (PublicJwk & { kid?: string; use?: string; alg?: string })[]).flatMap(
    (jwk): CachedKey[] => {
      if (jwk === null || typeof jwk !== "object" || (jwk.use ?? "sig") !== "sig") return []
      try {
        return [{ kid: jwk.kid, alg: jwk.alg, key: toPublicKey(jwk) }]
      } catch {
        return [] // Providers may list key types we don't support next to ones we do.
      }
    },
  )
  if (out.length === 0) throw new Error("the key set has no usable signing keys")
  return out
}

function checkUrl(raw: string): URL {
  const url = new URL(raw)
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.protocol === "https:" || (url.protocol === "http:" && local)) return url
  throw new Error(
    `@hyper/auth-jwt: jwksUrl must use https, got "${raw}". Why: whoever can change the response can sign in as anyone.`,
  )
}
