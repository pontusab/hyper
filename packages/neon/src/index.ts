/**
 * @hyper/neon — Neon Managed Better Auth sessions on `ctx.auth`.
 *
 *   const auth = neonAuth({ baseUrl: env.NEON_AUTH_BASE_URL })
 *
 *   new Hyper()
 *     .use(auth)
 *     .get("/me", async ({ ctx }) => ({ id: (await ctx.auth.require()).userId }))
 *
 * Tokens are verified locally against the branch's JWKS, so a request makes no call to
 * Neon once the keys are cached.
 */

import { type AuthExtension, authContext } from "@hyper/auth"
import {
  JwksUnavailableError,
  JwtError,
  type JwtPayload,
  compileJwksVerifier,
} from "@hyper/auth-jwt"
import { HyperError, isThenable } from "@hyper/core"

export { requireSession } from "@hyper/auth"

/** Upper bound on raw JWT length before parsing, preventing oversized-header DoS. */
const MAX_TOKEN_LENGTH = 16_384

/** The session's active organization, from the token's `o` claim. */
export interface NeonAuthOrganization {
  readonly id: string
  readonly slug?: string
  /** The user's role in the organization, such as `owner`, `admin`, or `member`. */
  readonly role?: string
}

/** A signed-in Managed Better Auth user, on `ctx.auth`. */
export interface NeonAuthSession {
  readonly userId: string
  readonly email?: string
  readonly name?: string
  readonly emailVerified?: boolean
  /** The token's `role` claim, `authenticated` for signed-in users. */
  readonly role?: string
  /** Present when the session has an active organization. */
  readonly organization?: NeonAuthOrganization
  /** Every verified claim, for fields this type doesn't name. */
  readonly claims: JwtPayload
  readonly token: string
}

export interface NeonAuthConfig {
  /** `NEON_AUTH_BASE_URL`, such as `https://ep-….neonauth.us-east-2.aws.neon.tech/neondb/auth`. */
  readonly baseUrl: string
  /** `NEON_AUTH_JWKS_URL`. Default: `<baseUrl>/.well-known/jwks.json`. Must share its origin. */
  readonly jwksUrl?: string
  /**
   * Where to find the token. Default: `Authorization: Bearer <token>`.
   * Return `null` or `undefined` when absent.
   */
  readonly getToken?: (
    req: Request,
  ) => string | null | undefined | Promise<string | null | undefined>
  /** How long to use fetched keys before checking for new ones. Default: 10 minutes. */
  readonly jwksMaxAgeMs?: number
  /** Allowed clock skew in seconds for `exp` / `nbf` checks. Default: 30 seconds. */
  readonly clockToleranceSec?: number
}

/**
 * Add `ctx.auth` from a Managed Better Auth JWT.
 *
 * Accepts only EdDSA tokens with a numeric `exp` claim whose `iss` and `aud` match the
 * origin of `baseUrl`, the way Neon issues them. Tokens for a banned user count as signed
 * out. Create it once and pass the same value to `.use()` in sub-apps, so a request looks
 * up its session once.
 */
export function neonAuth(config: NeonAuthConfig): AuthExtension<NeonAuthSession> {
  const base = parseAuthUrl(config.baseUrl, "baseUrl")
  if (base.search !== "" || base.hash !== "") {
    throw new Error(
      `@hyper/neon: baseUrl must not include a query string or fragment, got "${config.baseUrl}". Fix: pass NEON_AUTH_BASE_URL without query parameters or fragments.`,
    )
  }

  const defaultJwksUrl = `${base.origin}${base.pathname.replace(/\/+$/, "")}/.well-known/jwks.json`
  const jwks =
    config.jwksUrl !== undefined ? parseAuthUrl(config.jwksUrl, "jwksUrl") : new URL(defaultJwksUrl)

  if (jwks.origin !== base.origin) {
    throw new Error(
      `@hyper/neon: jwksUrl must be on ${base.origin}, the origin of baseUrl. Why: keys from another host would accept that host's tokens. Fix: use NEON_AUTH_BASE_URL and NEON_AUTH_JWKS_URL from the same \`neon env pull\`.`,
    )
  }

  if (
    config.jwksMaxAgeMs !== undefined &&
    (typeof config.jwksMaxAgeMs !== "number" ||
      !Number.isFinite(config.jwksMaxAgeMs) ||
      config.jwksMaxAgeMs <= 0)
  ) {
    throw new Error(
      `@hyper/neon: jwksMaxAgeMs must be a positive finite number, got ${String(config.jwksMaxAgeMs)}.`,
    )
  }

  if (
    config.clockToleranceSec !== undefined &&
    (typeof config.clockToleranceSec !== "number" ||
      !Number.isFinite(config.clockToleranceSec) ||
      config.clockToleranceSec < 0)
  ) {
    throw new Error(
      `@hyper/neon: clockToleranceSec must be a non-negative finite number, got ${String(config.clockToleranceSec)}.`,
    )
  }

  const verifier = compileJwksVerifier({
    jwksUrl: jwks.href,
    algorithms: ["EdDSA"],
    issuer: base.origin,
    audience: base.origin,
    ...(config.jwksMaxAgeMs !== undefined && { jwksMaxAgeMs: config.jwksMaxAgeMs }),
    ...(config.clockToleranceSec !== undefined && { clockToleranceSec: config.clockToleranceSec }),
  })
  const extract = config.getToken ?? bearerToken

  const verifyToken = (
    token: string | null | undefined,
  ): NeonAuthSession | null | Promise<NeonAuthSession | null> => {
    if (!token || token.length > MAX_TOKEN_LENGTH) return null
    let result: ReturnType<typeof verifier.verify>
    try {
      result = verifier.verify(token)
    } catch (e) {
      return handleVerifyError(e)
    }
    if (isThenable<{ payload: JwtPayload }>(result)) {
      return result.then(
        (verified) => toVerifiedSession(verified.payload, token),
        handleVerifyError,
      )
    }
    return toVerifiedSession(result.payload, token)
  }

  return authContext<NeonAuthSession>({
    key: verifier,
    lookup(req) {
      const token = extract(req)
      return isThenable<string | null | undefined>(token)
        ? token.then(verifyToken)
        : verifyToken(token)
    },
  })
}

function handleVerifyError(e: unknown): null {
  if (e instanceof JwtError) return null
  if (e instanceof JwksUnavailableError) {
    throw new HyperError({
      status: 503,
      code: "auth_unavailable",
      message: "Sign-in can't be checked right now. Try again shortly.",
    })
  }
  throw e
}

function toVerifiedSession(claims: JwtPayload, token: string): NeonAuthSession | null {
  if (
    typeof claims.sub !== "string" ||
    claims.sub.trim().length === 0 ||
    typeof claims.exp !== "number" ||
    claims.banned === true
  ) {
    return null
  }
  return toSession(claims, claims.sub, token)
}

function toSession(claims: JwtPayload, userId: string, token: string): NeonAuthSession {
  const { email, name, emailVerified, role } = claims
  const organization = toOrganization(claims.o)
  return {
    userId,
    ...(typeof email === "string" && email.length > 0 && { email }),
    ...(typeof name === "string" && { name }),
    ...(typeof emailVerified === "boolean" && { emailVerified }),
    ...(typeof role === "string" && role.length > 0 && { role }),
    ...(organization !== undefined && { organization }),
    claims,
    token,
  }
}

function toOrganization(claim: unknown): NeonAuthOrganization | undefined {
  if (claim === null || typeof claim !== "object" || Array.isArray(claim)) return undefined
  const { id, slug, role } = claim as Record<string, unknown>
  if (typeof id !== "string" || id.trim().length === 0) return undefined
  return {
    id,
    ...(typeof slug === "string" && slug.length > 0 && { slug }),
    ...(typeof role === "string" && role.length > 0 && { role }),
  }
}

function parseAuthUrl(raw: string, name: "baseUrl" | "jwksUrl"): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(
      `@hyper/neon: ${name} must be a URL, got "${raw}". Fix: run \`neon env pull\` and pass NEON_AUTH_BASE_URL.`,
    )
  }
  const isLoopback =
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]"
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new Error(
      `@hyper/neon: ${name} must use https, got "${raw}". Why: whoever can tamper with an unencrypted auth URL can forge sessions.`,
    )
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(
      `@hyper/neon: ${name} must not contain embedded credentials. Fix: pass the public Neon Auth URL without username or password.`,
    )
  }
  return url
}

function isAsciiSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
}

function bearerToken(req: Request): string | null {
  const raw = req.headers.get("authorization")
  if (!raw) return null
  const header = raw.trim()
  if (header.length <= 7) return null
  if (
    (header.charCodeAt(0) | 32) !== 98 /* b */ ||
    (header.charCodeAt(1) | 32) !== 101 /* e */ ||
    (header.charCodeAt(2) | 32) !== 97 /* a */ ||
    (header.charCodeAt(3) | 32) !== 114 /* r */ ||
    (header.charCodeAt(4) | 32) !== 101 /* e */ ||
    (header.charCodeAt(5) | 32) !== 114 /* r */ ||
    !isAsciiSpace(header.charCodeAt(6))
  ) {
    return null
  }
  let start = 7
  while (start < header.length && isAsciiSpace(header.charCodeAt(start))) start++
  if (start >= header.length) return null
  for (let i = start; i < header.length; i++) {
    if (isAsciiSpace(header.charCodeAt(i))) return null
  }
  return header.slice(start)
}
