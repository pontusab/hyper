/**
 * @hyper/auth-jwt — JWT authentication middleware + `.auth()` route sugar.
 *
 *   app({ plugins: [authJwtPlugin({ secret: env.JWT_SECRET })] })
 *   route.get("/me").auth().handle((c) => ok({ user: c.ctx.user }))
 *
 * `route.auth()` is a thin wrapper around `route.meta({ auth: true })`
 * plus a pre-chained middleware that enforces presence of `ctx.user`.
 */

import { RouteBuilder, isThenable } from "@hyper/core"
import type { HyperPlugin, Middleware } from "@hyper/core"
import { JwtError, type JwtPayload, type VerifyOptions, compileJwtVerifier } from "./jwt.ts"

export { JwtError, compileJwtVerifier, verifyJwt, verifyJwtSync } from "./jwt.ts"
export type {
  CompiledJwtVerifier,
  JwtAlgorithm,
  JwtHeader,
  JwtPayload,
  VerifyOptions,
} from "./jwt.ts"

/**
 * Default `ctx.user` shape when no `loadUser` is supplied. Mirrors the
 * populated fields in the middleware below.
 */
export interface AuthUser {
  readonly sub: string
  readonly scope?: string | readonly string[]
}

export interface AuthJwtConfig extends VerifyOptions {
  /** Optional: map verified payload → ctx.user. */
  readonly loadUser?: (payload: JwtPayload) => unknown | Promise<unknown>
  /** Optional: where to look for the token. Default: Authorization: Bearer … */
  readonly extract?: (req: Request) => string | null
  /**
   * Opt out of the 32-byte secret length check. Off by default — a secret
   * shorter than 32 bytes is a bootable footgun and Hyper fails fast.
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
  if (opts.allowShort) return
  const bytes =
    secret === undefined
      ? 0
      : typeof secret === "string"
        ? new TextEncoder().encode(secret).byteLength
        : secret.byteLength
  if (bytes < MIN_JWT_SECRET_BYTES) {
    throw new Error(
      `@hyper/auth-jwt: secret is ${bytes} bytes; minimum is ${MIN_JWT_SECRET_BYTES}. Why: short HS256 secrets are brute-forceable in hours on commodity hardware. Fix: generate a 32+ byte secret (e.g., \`openssl rand -base64 48\`) or pass \`allowShortSecret: true\` at your own risk.`,
    )
  }
}

declare module "@hyper/core" {
  interface AppContext {
    /**
     * The authenticated user. Defaults to the `AuthUser` shape
     * populated by the middleware when no `loadUser` is supplied.
     *
     * To type a custom shape, augment this interface in your app:
     *   declare module "@hyper/core" {
     *     interface AppContext { user?: MyUser }
     *   }
     */
    readonly user?: AuthUser
    readonly jwt?: JwtPayload
  }
}

const UNAUTH_HEADERS = new Headers({
  "content-type": "application/json",
  "www-authenticate": 'Bearer realm="hyper", error="invalid_token"',
})
const UNAUTH_INIT: ResponseInit = { status: 401, headers: UNAUTH_HEADERS }

export function authJwt(config: AuthJwtConfig): Middleware {
  validateJwtSecret(config.secret, { allowShort: config.allowShortSecret ?? false })
  const extract = config.extract ?? defaultExtract
  const verifier = compileJwtVerifier(config)
  const loadUser = config.loadUser

  return ({ ctx, req, next }) => {
    const token = extract(req)
    if (!token) return unauthorized("missing_token")
    let payload: JwtPayload
    try {
      payload = verifier.verify(token).payload
    } catch (e) {
      if (e instanceof JwtError) return unauthorized(e.code)
      throw e
    }
    const mutCtx = ctx as { jwt?: JwtPayload; user?: unknown }
    mutCtx.jwt = payload
    if (loadUser !== undefined) {
      const userOrP = loadUser(payload)
      if (isThenable<unknown>(userOrP)) {
        return userOrP.then((u) => {
          mutCtx.user = u
          return next()
        })
      }
      mutCtx.user = userOrP
    } else {
      mutCtx.user = { sub: payload.sub, scope: payload.scope }
    }
    return next()
  }
}

function defaultExtract(req: Request): string | null {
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

function unauthorized(code: string): Response {
  return new Response(`{"error":"unauthorized","code":${JSON.stringify(code)}}`, UNAUTH_INIT)
}

/**
 * Plugin — installs the `.auth()` method on the route builder prototype.
 * Consumers only need to chain `use(authJwt(...))` on protected routes,
 * or call `.auth()` as sugar.
 */
export function authJwtPlugin(config: AuthJwtConfig): HyperPlugin {
  validateJwtSecret(config.secret, { allowShort: config.allowShortSecret ?? false })
  installAuthMethod(authJwt(config))
  return {
    name: "@hyper/auth-jwt",
  }
}

/**
 * Install `.auth()` on the RouteBuilder prototype. Safe to call many times —
 * idempotent. Exported so tests and userland can pre-install without a plugin.
 */
export function installAuthMethod(mw: Middleware): void {
  const proto = (
    RouteBuilder as unknown as {
      prototype: {
        auth?: () => unknown
        use: (m: Middleware) => unknown
        meta: (m: Record<string, unknown>) => { use: (m: Middleware) => unknown }
      }
    }
  ).prototype
  if (proto.auth) return
  proto.auth = function auth(this: {
    meta: (m: Record<string, unknown>) => { use: (m: Middleware) => unknown }
  }) {
    return this.meta({ auth: true }).use(mw)
  }
}
