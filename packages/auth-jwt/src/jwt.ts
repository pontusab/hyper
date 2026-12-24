/**
 * Verify-only JWT implementation: HMAC with a shared `secret`, or RSA, ECDSA, and Ed25519
 * with a `publicKey` or a provider's JWKS (see `jwks.ts`).
 *
 * The kind of key decides which algorithms are possible. A public key never verifies an
 * HMAC token, because anyone could sign one with it.
 *
 * It doesn't sign: tokens come from your auth provider or login route.
 */

import {
  type JsonWebKeyInput,
  KeyObject,
  createHmac,
  createPublicKey,
  verify as cryptoVerify,
  timingSafeEqual,
} from "node:crypto"

export type HmacAlgorithm = "HS256" | "HS384" | "HS512"
export type PublicKeyAlgorithm = "RS256" | "RS384" | "RS512" | "ES256" | "ES384" | "EdDSA"
export type JwtAlgorithm = HmacAlgorithm | PublicKeyAlgorithm

/** A public key in JSON form, as listed in a JWKS. */
export interface PublicJwk {
  readonly kty: string
  readonly [field: string]: unknown
}

export interface JwtHeader {
  readonly alg: string
  readonly kid?: string
  readonly typ?: string
}

export interface JwtPayload {
  readonly iss?: string
  readonly aud?: string | readonly string[]
  readonly sub?: string
  readonly exp?: number
  readonly nbf?: number
  readonly iat?: number
  readonly scope?: string
  readonly [k: string]: unknown
}

export interface VerifyOptions {
  /** Shared secret for HS256, HS384, and HS512. */
  readonly secret?: string | Uint8Array
  /** Public key for RS*, ES*, and EdDSA: PEM text, a JWK, or a `KeyObject`. */
  readonly publicKey?: string | PublicJwk | KeyObject
  /** Default: `["HS256"]` with a secret, otherwise every algorithm the public key supports. */
  readonly algorithms?: readonly JwtAlgorithm[]
  readonly issuer?: string
  readonly audience?: string
  readonly clockToleranceSec?: number
  /**
   * Opt out of the 32-byte secret length check. Off by default — a secret
   * shorter than 32 bytes is a bootable footgun and Hyper fails fast.
   * Empty or missing secrets are always rejected.
   */
  readonly allowShortSecret?: boolean
}

/** Minimum secret length we enforce at boot. 32 bytes = 256 bits. */
export const MIN_JWT_SECRET_BYTES = 32

/** Validates a JWT secret against the minimum-length rule. Throws with why/fix. */
export function validateJwtSecret(
  secret: string | Uint8Array | undefined,
  opts: { readonly allowShort?: boolean } = {},
): void {
  const bytes =
    secret === undefined
      ? 0
      : typeof secret === "string"
        ? Buffer.byteLength(secret, "utf8")
        : secret.byteLength
  if (bytes === 0) {
    throw new Error(
      `@hyper/auth-jwt: secret is missing or empty; minimum is ${MIN_JWT_SECRET_BYTES} bytes. Why: an empty HMAC secret allows anyone to forge tokens. Fix: generate a 32+ byte secret (e.g., \`openssl rand -base64 48\`).`,
    )
  }
  if (opts.allowShort) return
  if (bytes < MIN_JWT_SECRET_BYTES) {
    throw new Error(
      `@hyper/auth-jwt: secret is ${bytes} bytes; minimum is ${MIN_JWT_SECRET_BYTES}. Why: short HS256 secrets are brute-forceable in hours on commodity hardware. Fix: generate a 32+ byte secret (e.g., \`openssl rand -base64 48\`) or pass \`allowShortSecret: true\` at your own risk.`,
    )
  }
}

export class JwtError extends Error {
  constructor(
    readonly code: string,
    msg: string,
  ) {
    super(msg)
  }
}

const HMAC_ALG: Record<HmacAlgorithm, "sha256" | "sha384" | "sha512"> = {
  HS256: "sha256",
  HS384: "sha384",
  HS512: "sha512",
}

interface PublicKeyAlg {
  readonly hash: "sha256" | "sha384" | "sha512" | null
  readonly keyType: "rsa" | "ec" | "ed25519"
  readonly curve?: string
}

const PUBLIC_KEY_ALG: Record<PublicKeyAlgorithm, PublicKeyAlg> = {
  RS256: { hash: "sha256", keyType: "rsa" },
  RS384: { hash: "sha384", keyType: "rsa" },
  RS512: { hash: "sha512", keyType: "rsa" },
  ES256: { hash: "sha256", keyType: "ec", curve: "prime256v1" },
  ES384: { hash: "sha384", keyType: "ec", curve: "secp384r1" },
  EdDSA: { hash: null, keyType: "ed25519" },
}

const MIN_RSA_BITS = 2048

/** Loads a public key, refusing kinds no supported algorithm can use. */
export function toPublicKey(key: string | PublicJwk | KeyObject): KeyObject {
  let out: KeyObject
  if (key instanceof KeyObject) out = key.type === "private" ? createPublicKey(key) : key
  else if (typeof key === "string") out = createPublicKey(key)
  else out = createPublicKey({ key: key as JsonWebKeyInput["key"], format: "jwk" })
  const bits = out.asymmetricKeyDetails?.modulusLength
  if (bits !== undefined && bits < MIN_RSA_BITS) {
    throw new Error(`@hyper/auth-jwt: RSA key is ${bits} bits; minimum is ${MIN_RSA_BITS}.`)
  }
  if (!Object.keys(PUBLIC_KEY_ALG).some((alg) => keySupports(out, alg))) {
    throw new Error(
      "@hyper/auth-jwt: unsupported public key. Use RSA, EC P-256, EC P-384, or Ed25519.",
    )
  }
  return out
}

export function keySupports(key: KeyObject, alg: string): boolean {
  if (!Object.hasOwn(PUBLIC_KEY_ALG, alg)) return false
  const want = PUBLIC_KEY_ALG[alg as PublicKeyAlgorithm]
  return (
    key.asymmetricKeyType === want.keyType &&
    (want.curve === undefined || key.asymmetricKeyDetails?.namedCurve === want.curve)
  )
}

/** Allowed algorithms for one kind of key. Listing one the key can't use is a config error. */
export function allowedAlgorithms(
  algorithms: readonly JwtAlgorithm[] | undefined,
  kind: "secret" | "public",
): ReadonlySet<string> {
  const possible = Object.keys(kind === "secret" ? HMAC_ALG : PUBLIC_KEY_ALG)
  if (algorithms === undefined) return kind === "secret" ? DEFAULT_ALGS : new Set(possible)
  const wrong = algorithms.filter((a) => !possible.includes(a))
  if (wrong.length > 0) {
    const fix =
      kind === "secret"
        ? "RS*, ES*, and EdDSA tokens need `publicKey` or `jwksUrl`"
        : "HS* tokens need `secret`"
    throw new Error(
      `@hyper/auth-jwt: ${wrong.join(", ")} can't be verified with a ${kind === "secret" ? "secret" : "public key"}. Supported: ${possible.join(", ")}. Fix: ${fix}.`,
    )
  }
  return new Set(algorithms)
}

export interface ParsedJwt {
  readonly header: JwtHeader
  /** Unverified until the signature has been checked. */
  readonly rawPayload: string
  readonly signed: string
  readonly signature: Buffer
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

export function parseJwt(token: string, allowed: ReadonlySet<string>): ParsedJwt {
  const dot1 = token.indexOf(".")
  if (dot1 <= 0) throw new JwtError("invalid_token", "malformed jwt")
  const dot2 = token.indexOf(".", dot1 + 1)
  if (dot2 <= dot1 + 1 || token.indexOf(".", dot2 + 1) !== -1) {
    throw new JwtError("invalid_token", "malformed jwt")
  }
  const rawHeader = token.slice(0, dot1)
  const rawPayload = token.slice(dot1 + 1, dot2)
  const rawSig = token.slice(dot2 + 1)
  if (!BASE64URL_RE.test(rawHeader) || !BASE64URL_RE.test(rawPayload)) {
    throw new JwtError("invalid_token", "malformed jwt")
  }
  const header = parsePart(rawHeader) as unknown as JwtHeader & { readonly crit?: unknown }
  // RFC 7515 §4.1.11: reject tokens declaring critical header extensions we do not implement.
  if ("crit" in header) {
    throw new JwtError("invalid_token", "unsupported critical header extension")
  }
  if (!allowed.has(header.alg)) {
    throw new JwtError("alg_not_allowed", `disallowed alg: ${header.alg}`)
  }
  if (!BASE64URL_RE.test(rawSig)) {
    throw new JwtError("invalid_token", "malformed jwt")
  }
  return {
    header,
    rawPayload,
    signed: token.slice(0, dot2),
    signature: Buffer.from(rawSig, "base64url"),
  }
}

export function checkPublicKeySignature(jwt: ParsedJwt, key: KeyObject): void {
  const alg = jwt.header.alg
  if (!keySupports(key, alg)) {
    throw new JwtError("alg_not_allowed", `key can't verify alg: ${alg}`)
  }
  const { hash } = PUBLIC_KEY_ALG[alg as PublicKeyAlgorithm]
  const ok = cryptoVerify(
    hash,
    Buffer.from(jwt.signed),
    { key, dsaEncoding: "ieee-p1363" },
    jwt.signature,
  )
  if (!ok) throw new JwtError("bad_signature", "jwt signature mismatch")
}

/** Checks `exp`, `nbf`, `iss`, and `aud`. Call it only after the signature. */
export function checkClaims(
  rawPayload: string,
  options: Pick<VerifyOptions, "issuer" | "audience" | "clockToleranceSec">,
): JwtPayload {
  const { issuer, audience } = options
  const skew = options.clockToleranceSec ?? 30
  const payload = parsePart(rawPayload) as JwtPayload
  const now = Math.floor(Date.now() / 1000)
  // `"exp": "1700000000"` would otherwise be skipped, giving a token that never expires.
  if (!isNumericDate(payload.exp) || !isNumericDate(payload.nbf)) {
    throw new JwtError("invalid_token", "exp and nbf must be numbers")
  }
  if (typeof payload.exp === "number" && now > payload.exp + skew) {
    throw new JwtError("expired", "jwt expired")
  }
  if (typeof payload.nbf === "number" && now + skew < payload.nbf) {
    throw new JwtError("not_yet_valid", "jwt not yet valid")
  }
  if (issuer && payload.iss !== issuer) {
    throw new JwtError("bad_issuer", `issuer ${payload.iss ?? ""} != ${issuer}`)
  }
  if (audience) {
    const aud = payload.aud
    const ok = Array.isArray(aud) ? aud.includes(audience) : aud === audience
    if (!ok) throw new JwtError("bad_audience", "aud mismatch")
  }
  return payload
}

function parsePart(part: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"))
  } catch {
    throw new JwtError("invalid_token", "malformed jwt")
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new JwtError("invalid_token", "malformed jwt")
  }
  return value as Record<string, unknown>
}

function isNumericDate(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value))
}

const DEFAULT_ALGS: ReadonlySet<string> = /* @__PURE__ */ new Set(["HS256"])

export interface CompiledJwtVerifier {
  verify(token: string): { header: JwtHeader; payload: JwtPayload }
}

/**
 * Prepares the key and options once, so verifying a token per request is a single
 * synchronous native call without WebCrypto's `importKey` or promises.
 */
export function compileJwtVerifier(options: VerifyOptions): CompiledJwtVerifier {
  if (options.publicKey !== undefined) {
    if (options.secret !== undefined) {
      throw new Error("@hyper/auth-jwt: set either `secret` or `publicKey`, not both.")
    }
    const key = toPublicKey(options.publicKey)
    const allowed = allowedAlgorithms(options.algorithms, "public")
    return {
      verify(token) {
        const jwt = parseJwt(token, allowed)
        checkPublicKeySignature(jwt, key)
        return { header: jwt.header, payload: checkClaims(jwt.rawPayload, options) }
      },
    }
  }

  const allowed = allowedAlgorithms(options.algorithms, "secret")
  validateJwtSecret(options.secret, { allowShort: options.allowShortSecret ?? false })
  const secret = options.secret!
  const secretBuf =
    typeof secret === "string"
      ? Buffer.from(secret, "utf8")
      : Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength)
  return {
    verify(token) {
      const jwt = parseJwt(token, allowed)
      const hash = HMAC_ALG[jwt.header.alg as HmacAlgorithm]
      const expected = createHmac(hash, secretBuf).update(jwt.signed).digest()
      if (expected.length !== jwt.signature.length || !timingSafeEqual(expected, jwt.signature)) {
        throw new JwtError("bad_signature", "jwt signature mismatch")
      }
      return { header: jwt.header, payload: checkClaims(jwt.rawPayload, options) }
    },
  }
}

export function verifyJwtSync(
  token: string,
  options: VerifyOptions,
): { header: JwtHeader; payload: JwtPayload } {
  return compileJwtVerifier(options).verify(token)
}

export async function verifyJwt(
  token: string,
  options: VerifyOptions,
): Promise<{ header: JwtHeader; payload: JwtPayload }> {
  return verifyJwtSync(token, options)
}
