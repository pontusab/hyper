/**
 * Minimal HS256/HS384/HS512 verify-only JWT implementation.
 *
 * We explicitly do NOT sign — in 2026 all first-party auth flows issue
 * tokens through the OAuth provider; server-side we just verify.
 *
 * For RS/ES we expose a verify hook — consumers plug in their JWKS
 * resolver via `jwks(url)` utility.
 */

import { createHmac, timingSafeEqual } from "node:crypto"

export type JwtAlgorithm = "HS256" | "HS384" | "HS512"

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
  readonly secret?: string | Uint8Array
  readonly algorithms?: readonly JwtAlgorithm[]
  readonly issuer?: string
  readonly audience?: string
  readonly clockToleranceSec?: number
}

export class JwtError extends Error {
  constructor(
    readonly code: string,
    msg: string,
  ) {
    super(msg)
  }
}

const HMAC_ALG: Record<JwtAlgorithm, "sha256" | "sha384" | "sha512"> = {
  HS256: "sha256",
  HS384: "sha384",
  HS512: "sha512",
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

const DEFAULT_ALGS: ReadonlySet<string> = new Set(["HS256"])

export interface CompiledJwtVerifier {
  verify(token: string): { header: JwtHeader; payload: JwtPayload }
}

/**
 * Pre-compile JWT verification options (secret Buffer + allowed alg Set)
 * once at startup so per-request HMAC verification runs synchronously via
 * native `createHmac` + SIMD `Buffer.from(..., "base64url")` with zero
 * WebCrypto `importKey` / Promise / TextEncoder overhead.
 */
export function compileJwtVerifier(options: VerifyOptions): CompiledJwtVerifier {
  const allowed = options.algorithms ? new Set<string>(options.algorithms) : DEFAULT_ALGS
  const secretBuf =
    options.secret === undefined
      ? null
      : typeof options.secret === "string"
        ? Buffer.from(options.secret, "utf8")
        : Buffer.from(options.secret.buffer, options.secret.byteOffset, options.secret.byteLength)
  const issuer = options.issuer
  const audience = options.audience
  const skew = options.clockToleranceSec ?? 30

  return {
    verify(token: string): { header: JwtHeader; payload: JwtPayload } {
      const dot1 = token.indexOf(".")
      if (dot1 <= 0) throw new JwtError("invalid_token", "malformed jwt")
      const dot2 = token.indexOf(".", dot1 + 1)
      if (dot2 <= dot1 + 1 || token.indexOf(".", dot2 + 1) !== -1) {
        throw new JwtError("invalid_token", "malformed jwt")
      }

      const h = token.slice(0, dot1)
      const p = token.slice(dot1 + 1, dot2)
      const sig = token.slice(dot2 + 1)

      const header = parsePart(h) as unknown as JwtHeader
      const alg = header.alg as JwtAlgorithm
      if (!allowed.has(alg)) throw new JwtError("alg_not_allowed", `disallowed alg: ${alg}`)

      const hmacAlg = HMAC_ALG[alg]
      if (!hmacAlg) throw new JwtError("alg_unsupported", `unsupported alg: ${alg}`)
      if (secretBuf === null) throw new JwtError("no_secret", "secret required for HMAC")

      const expected = createHmac(hmacAlg, secretBuf).update(token.slice(0, dot2)).digest()
      const actual = Buffer.from(sig, "base64url")
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        throw new JwtError("bad_signature", "jwt signature mismatch")
      }

      const payload = parsePart(p) as JwtPayload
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
      return { header, payload }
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
