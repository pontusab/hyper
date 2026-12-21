import { createHmac } from "node:crypto"
import { authJwt } from "@hyper/auth-jwt"
import { type AppContext, type Middleware, unauthorized } from "@hyper/core"
import type { AppConfigValues } from "../config.ts"
import { type ProjectRecord, type PublicUser, type UserRole, toPublicUser } from "../db/schema.ts"
import { forbiddenRoleError, projectAccessDeniedError, projectNotFoundError } from "../errors.ts"

export interface AccessTokenClaims {
  readonly sub: string
  readonly email: string
  readonly role: UserRole
}

/**
 * Signs an HS256 JWT compatible with `@hyper/auth-jwt`'s verifier.
 *
 * `@hyper/auth-jwt` is intentionally verify-only; apps that issue their own
 * tokens sign them here with Bun's native crypto HMAC.
 */
export function signAccessToken(
  claims: AccessTokenClaims,
  config: Pick<AppConfigValues, "jwtSecret" | "jwtIssuer" | "jwtTtlSec">,
): string {
  const nowSec = Math.floor(Date.now() / 1000)
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(
    JSON.stringify({
      iss: config.jwtIssuer,
      sub: claims.sub,
      email: claims.email,
      role: claims.role,
      scope: claims.role,
      iat: nowSec,
      exp: nowSec + config.jwtTtlSec,
    }),
  ).toString("base64url")
  const signingInput = `${header}.${payload}`
  const sig = createHmac("sha256", config.jwtSecret).update(signingInput).digest("base64url")
  return `${signingInput}.${sig}`
}

/**
 * Verifies the Bearer JWT via `@hyper/auth-jwt` and hydrates `ctx.currentUser`
 * from `ctx.store`. Rejects missing, expired, or unknown-user tokens with 401.
 */
export function createRequireAuth(
  config: Pick<AppConfigValues, "jwtSecret" | "jwtIssuer">,
): Middleware {
  const verifyBearer = authJwt({
    secret: config.jwtSecret,
    issuer: config.jwtIssuer,
    algorithms: ["HS256"],
  })

  return (args) =>
    verifyBearer({
      ...args,
      next: () => {
        const sub = args.ctx.jwt?.sub
        if (!sub) {
          return unauthorized({ code: "invalid_token", message: "Token missing subject claim." })
        }
        const record = args.ctx.store.findUserById(sub)
        if (!record) {
          return unauthorized({
            code: "user_not_found",
            message: "Token subject no longer exists.",
          })
        }
        ;(args.ctx as { currentUser?: PublicUser }).currentUser = toPublicUser(record)
        return args.next()
      },
    })
}

/** Requires `ctx.currentUser` to hold one of the allowed workspace roles. */
export function requireRole(...roles: readonly UserRole[]): Middleware {
  return ({ ctx, next }) => {
    const user = ctx.currentUser
    if (!user) {
      return unauthorized({ code: "missing_token", message: "Authentication required." })
    }
    if (!roles.includes(user.role)) {
      throw forbiddenRoleError(roles.join(" | "), user.role)
    }
    return next()
  }
}

/** Narrow helper for handlers protected by `requireAuth`. */
export function getAuthUser(ctx: AppContext): PublicUser {
  if (!ctx.currentUser) {
    throw new Error("requireAuth middleware must run before calling getAuthUser()")
  }
  return ctx.currentUser
}

/**
 * Loads a project and verifies the authenticated user is either a workspace
 * admin or a member of that project. Throws structured 404/403 HyperErrors.
 */
export function assertProjectMember(ctx: AppContext, projectId: string): ProjectRecord {
  const user = getAuthUser(ctx)
  const project = ctx.store.findProjectById(projectId)
  if (!project) throw projectNotFoundError(projectId)
  if (user.role !== "admin" && !project.memberIds.includes(user.id)) {
    throw projectAccessDeniedError(projectId)
  }
  return project
}
