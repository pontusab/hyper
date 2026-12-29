/**
 * @hyper/auth-jwt — JWT authentication middleware + `.auth()` route sugar.
 *
 *   // Protects every route registered after it, or a single sub-app or route.
 *   new Hyper().use(authJwt({ secret: env.JWT_SECRET }))
 *
 *   // Protects every route in the app, except those with `meta: { auth: false }`.
 *   app({ plugins: [authJwtPlugin({ secret: env.JWT_SECRET })] })
 *
 * The plugin also installs `route.auth()`, sugar for `.meta({ auth: true })`.
 */

import { HyperError, RouteBuilder, applyMiddleware, isThenable, tagMiddleware } from "@hyper/core"
import type {
  AppContext,
  HyperErrorPayload,
  HyperPlugin,
  Middleware,
  MiddlewareArgs,
  TypedMiddleware,
  TypedResponse,
} from "@hyper/core"
import { type JwksOptions, JwksUnavailableError, compileJwksVerifier } from "./jwks.ts"
import { JwtError, type JwtPayload, type VerifyOptions, compileJwtVerifier } from "./jwt.ts"

export { JwksUnavailableError, compileJwksVerifier } from "./jwks.ts"
export type { JwksOptions, JwksVerifier, JwksVerifyOptions } from "./jwks.ts"
export {
  JwtError,
  MIN_JWT_SECRET_BYTES,
  compileJwtVerifier,
  validateJwtSecret,
  verifyJwt,
  verifyJwtSync,
} from "./jwt.ts"
export type {
  CompiledJwtVerifier,
  HmacAlgorithm,
  JwtAlgorithm,
  JwtHeader,
  JwtPayload,
  PublicJwk,
  PublicKeyAlgorithm,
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

type Truthy<T> = Exclude<T, null | undefined | false | 0 | "">

/** Set one of `secret`, `publicKey`, or `jwksUrl`. */
export interface AuthJwtConfig<U = AuthUser> extends VerifyOptions, Partial<JwksOptions> {
  /** Optional: map verified payload → ctx.user. Returning any falsy value rejects the request. */
  readonly loadUser?: (
    payload: JwtPayload,
  ) => U | null | undefined | false | Promise<U | null | undefined | false>
  /** Optional: where to look for the token. Default: Authorization: Bearer … */
  readonly extract?: (req: Request) => string | null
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

let cachedUnauthInit: ResponseInit | null = null

function getUnauthInit(): ResponseInit {
  return (cachedUnauthInit ??= {
    status: 401,
    headers: new Headers({
      "content-type": "application/json",
      "www-authenticate": 'Bearer realm="hyper", error="invalid_token"',
    }),
  })
}

export function authJwt<U>(
  config: Omit<AuthJwtConfig<U>, "loadUser"> & {
    readonly loadUser: (
      payload: JwtPayload,
    ) => U | null | undefined | false | Promise<U | null | undefined | false>
  },
): TypedMiddleware<
  TypedResponse<401, HyperErrorPayload<401, string>>,
  { readonly user: Truthy<U>; readonly jwt: JwtPayload }
>
export function authJwt(
  config: AuthJwtConfig<AuthUser>,
): TypedMiddleware<
  TypedResponse<401, HyperErrorPayload<401, string>>,
  { readonly user: AuthUser; readonly jwt: JwtPayload }
>
export function authJwt(
  config: AuthJwtConfig<unknown>,
): TypedMiddleware<
  TypedResponse<401, HyperErrorPayload<401, string>>,
  { readonly user: unknown; readonly jwt: JwtPayload }
> {
  const extract = config.extract ?? defaultExtract
  const verifier = compileVerifier(config)
  const loadUser = config.loadUser

  const mw: Middleware = ({ ctx, req, next }) => {
    const token = extract(req)
    if (!token) return unauthorized("missing_token")
    let verified: ReturnType<typeof verifier.verify>
    try {
      verified = verifier.verify(token)
    } catch (e) {
      return rejected(e)
    }
    if (!isThenable<{ payload: JwtPayload }>(verified)) return signIn(verified.payload, ctx, next)
    return verified.then((v) => signIn(v.payload, ctx, next), rejected)
  }

  const signIn = (
    payload: JwtPayload,
    ctx: AppContext,
    next: MiddlewareArgs["next"],
  ): ReturnType<Middleware> => {
    const mutCtx = ctx as { jwt?: JwtPayload; user?: unknown }
    mutCtx.jwt = payload
    if (loadUser !== undefined) {
      const userOrP = loadUser(payload)
      if (isThenable<unknown>(userOrP)) {
        return userOrP.then((u) => {
          if (!u) return unauthorized("unknown_user")
          mutCtx.user = u
          return next()
        })
      }
      if (!userOrP) return unauthorized("unknown_user")
      mutCtx.user = userOrP
    } else {
      mutCtx.user = { sub: payload.sub, scope: payload.scope }
    }
    return next()
  }
  return tagMiddleware(mw, "@hyper/auth-jwt")
}

function compileVerifier(config: AuthJwtConfig<unknown>) {
  if (config.jwksUrl !== undefined) {
    if (config.secret !== undefined || config.publicKey !== undefined) {
      throw new Error("@hyper/auth-jwt: set only one of `secret`, `publicKey`, and `jwksUrl`.")
    }
    return compileJwksVerifier({ ...config, jwksUrl: config.jwksUrl })
  }
  return compileJwtVerifier(config)
}

function rejected(e: unknown): Response {
  if (e instanceof JwtError) return unauthorized(e.code)
  if (e instanceof JwksUnavailableError) {
    throw new HyperError({
      status: 503,
      code: "auth_unavailable",
      message: "Sign-in can't be checked right now. Try again shortly.",
    })
  }
  throw e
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
  return new Response(`{"error":"unauthorized","code":${JSON.stringify(code)}}`, getUnauthInit())
}

/**
 * Requires a valid token on every route in the app, whatever the registration
 * order, including static text routes. Opt a route out with `meta: { auth: false }`.
 */
export function authJwtPlugin(config: AuthJwtConfig): HyperPlugin {
  const mw = authJwt(config)
  installAuthMethod()
  return {
    name: "@hyper/auth-jwt",
    transformRoute(route) {
      const meta = route.meta as Record<PropertyKey, unknown>
      if (meta.auth === false) return route
      return applyMiddleware(route, [mw], route.path)
    },
  }
}

/**
 * Install `.auth()` on the RouteBuilder prototype. Safe to call many times —
 * idempotent. Tags routes with `meta: { auth: true }` so each app's
 * `authJwtPlugin()` attaches its own verifier in `transformRoute`.
 */
export function installAuthMethod(_mw?: Middleware): void {
  const proto = (
    RouteBuilder as unknown as {
      prototype: {
        auth?: () => unknown
        meta: (m: Record<PropertyKey, unknown>) => unknown
      }
    }
  ).prototype
  if (proto.auth) return
  proto.auth = function auth(this: { meta: (m: Record<PropertyKey, unknown>) => unknown }) {
    return this.meta({ auth: true })
  }
}
