/**
 * @hyper/neon — Neon Managed Better Auth sessions on `ctx.auth`.
 *
 *   const auth = neonAuth({ baseUrl: process.env.NEON_AUTH_BASE_URL! })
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
import { HyperError } from "@hyper/core"

export { requireSession } from "@hyper/auth"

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
  /** Where to find the token. Default: `Authorization: Bearer <token>`. Return `null` when absent. */
  readonly getToken?: (req: Request) => string | null | undefined
  /** How long to use fetched keys before checking for new ones. Default: 10 minutes. */
  readonly jwksMaxAgeMs?: number
}

/**
 * Add `ctx.auth` from a Managed Better Auth JWT.
 *
 * Accepts only EdDSA tokens whose `iss` and `aud` are the origin of `baseUrl`, the way Neon
 * issues them. Tokens for a banned user count as signed out. Create it once and pass the same
 * value to `.use()` in sub-apps, so a request looks up its session once.
 */
export function neonAuth(config: NeonAuthConfig): AuthExtension<NeonAuthSession> {
  const origin = authOrigin(config.baseUrl)
  const jwksUrl = config.jwksUrl ?? `${config.baseUrl.replace(/\/+$/, "")}/.well-known/jwks.json`
  if (authOrigin(jwksUrl, "jwksUrl") !== origin) {
    throw new Error(
      `@hyper/neon: jwksUrl must be on ${origin}, the origin of baseUrl. Why: keys from another host would accept that host's tokens. Fix: use NEON_AUTH_BASE_URL and NEON_AUTH_JWKS_URL from the same \`neon env pull\`.`,
    )
  }
  const verifier = compileJwksVerifier({
    jwksUrl,
    algorithms: ["EdDSA"],
    issuer: origin,
    audience: origin,
    ...(config.jwksMaxAgeMs !== undefined && { jwksMaxAgeMs: config.jwksMaxAgeMs }),
  })
  const extract = config.getToken ?? bearerToken

  return authContext<NeonAuthSession>({
    key: verifier,
    async lookup(req) {
      const token = extract(req)
      if (!token) return null
      let claims: JwtPayload
      try {
        claims = (await verifier.verify(token)).payload
      } catch (e) {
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
      if (typeof claims.sub !== "string" || !claims.sub || claims.banned === true) return null
      return toSession(claims, claims.sub, token)
    },
  })
}

function toSession(claims: JwtPayload, userId: string, token: string): NeonAuthSession {
  const { email, name, emailVerified, role } = claims
  const organization = toOrganization(claims.o)
  return {
    userId,
    ...(typeof email === "string" && { email }),
    ...(typeof name === "string" && { name }),
    ...(typeof emailVerified === "boolean" && { emailVerified }),
    ...(typeof role === "string" && { role }),
    ...(organization !== undefined && { organization }),
    claims,
    token,
  }
}

function toOrganization(claim: unknown): NeonAuthOrganization | undefined {
  if (claim === null || typeof claim !== "object") return undefined
  const { id, slug, role } = claim as Record<string, unknown>
  if (typeof id !== "string" || !id) return undefined
  return {
    id,
    ...(typeof slug === "string" && { slug }),
    ...(typeof role === "string" && { role }),
  }
}

function authOrigin(raw: string, name = "baseUrl"): string {
  try {
    return new URL(raw).origin
  } catch {
    throw new Error(
      `@hyper/neon: ${name} must be a URL, got "${raw}". Fix: run \`neon env pull\` and pass NEON_AUTH_BASE_URL.`,
    )
  }
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization")
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}
