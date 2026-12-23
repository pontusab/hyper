/**
 * @hyper/oauth — zero-dependency OAuth 2.1 and OpenID Connect sign-in for Hyper.
 *
 * Mounts login, callback, and logout routes, enforces PKCE S256, signed HttpOnly
 * transaction cookies, constant-time `state`/`nonce` checks, JWKS ID-token verification,
 * automatic session rotation (`ctx.session.regenerate()`), and wires the authenticated
 * user onto `ctx.auth` so `ctx.auth.require()` and `requireSession()` work uniformly.
 */

import { type AuthExtension, RequestAuth, authExtension } from "@hyper/auth"
import type { JwtPayload } from "@hyper/auth-jwt"
import { type AppContext, HyperError, redirect } from "@hyper/core"
import type { SessionHandle } from "@hyper/session"
import {
  assertSecureUrl,
  constantTimeEqual,
  createPkcePair,
  isLoopbackUrl,
  randomToken,
  readCookie,
  sanitizeReturnTo,
  signTransaction,
  validateOAuthSecret,
  validateRedirectTarget,
  verifyTransaction,
} from "./crypto.ts"
import type { OAuthProfile, OAuthProvider, OAuthTokens } from "./providers.ts"

export { requireSession } from "@hyper/auth"
export { MIN_OAUTH_SECRET_BYTES, sanitizeReturnTo, validateOAuthSecret } from "./crypto.ts"
export { discord, github, google, linear, microsoft, oauthProvider, oidc } from "./providers.ts"
export type {
  CustomOAuthProviderConfig,
  OAuthProfile,
  OAuthProvider,
  OAuthTokens,
  OidcProviderConfig,
  PresetProviderConfig,
  ResolvedEndpoints,
} from "./providers.ts"

export interface OnSignInArgs {
  readonly provider: string
  readonly profile: OAuthProfile
  readonly tokens: OAuthTokens
  readonly idTokenClaims?: JwtPayload
  readonly ctx: AppContext
  readonly req: Request
}

export type OnSignInResult<U extends object> =
  U | { readonly user: U; readonly redirectTo?: string }

export interface OAuthConfig<U extends object> {
  /** One or more OAuth 2.1 / OIDC providers (`google()`, `github()`, `oidc()`, …). */
  readonly providers: readonly OAuthProvider[]
  /**
   * Public origin of your app (e.g. `"https://app.example.com"`).
   * Callback URLs are derived as `<redirectBase><basePath>/<provider>/callback`.
   */
  readonly redirectBase: string
  /**
   * HMAC secret (>= 32 bytes) used to sign the short-lived OAuth transaction cookie.
   * May be the same secret passed to `session({ secret })`.
   */
  readonly cookieSecret: string
  /** Route prefix for mounted auth routes. Default: `"/auth"`. */
  readonly basePath?: string
  /** Session key storing the authenticated user on `ctx.session`. Default: `"user"`. */
  readonly sessionKey?: string
  /**
   * Default redirect after successful sign-in when no `?returnTo=` is passed.
   * Accepts a relative path (`"/dashboard"`) or an HTTPS frontend URL (`"https://app.example.com/dashboard"`).
   * Default: `"/"`.
   */
  readonly successRedirect?: string
  /**
   * Optional redirect on callback errors (e.g. user clicked Cancel on consent screen).
   * Appends `?error=<code>` (never raw upstream messages). When omitted, returns a JSON `HyperError`.
   */
  readonly errorRedirect?: string
  /** Optional redirect after `POST <basePath>/logout`. When omitted, returns `204 No Content`. */
  readonly logoutRedirect?: string
  /** Transaction cookie name. Default: `"hyper.oauth"`. */
  readonly cookieName?: string
  /** Transaction cookie TTL in ms. Default: 10 minutes. */
  readonly transactionTtlMs?: number
  /** Set `Secure` attribute on the transaction cookie. Default: `true` for HTTPS, `false` for loopback HTTP. */
  readonly secureCookie?: boolean
  /** Opt out of the 32-byte secret minimum for local tests only. Default: `false`. */
  readonly allowShortSecret?: boolean
  /** Allow non-loopback `http://` `redirectBase` for local tests only. Default: `false`. */
  readonly allowInsecureHttp?: boolean
  /** Custom `fetch` implementation (for unit tests / custom transports). Default: `globalThis.fetch`. */
  readonly fetch?: typeof fetch
  /**
   * Called on every verified sign-in (new or returning user). Upsert the user in your
   * database if needed and return the session user object. `@hyper/oauth` automatically
   * regenerates the session ID and stores the returned user on `ctx.session` under
   * `sessionKey`, surfacing it on `ctx.auth`.
   */
  readonly onSignIn: (args: OnSignInArgs) => OnSignInResult<U> | Promise<OnSignInResult<U>>
}

export interface OAuthHandlers {
  readonly login: (args: { readonly req: Request }) => Promise<Response>
  readonly callback: (args: {
    readonly req: Request
    readonly ctx: AppContext
  }) => Promise<Response>
}

export interface OAuthExtension<U extends object> extends AuthExtension<U> {
  /** Sub-app extension that types and attaches `ctx.auth` without re-mounting routes. */
  readonly withAuth: AuthExtension<U>
  /** Standalone login + callback handlers for mounting a provider at custom paths. */
  readonly handlers: (providerId: string, opts?: { readonly redirectUri?: string }) => OAuthHandlers
}

const DEFAULT_TRANSACTION_TTL_MS = 10 * 60_000
const TOKEN_TIMEOUT_MS = 8_000

function normalizeBasePath(raw: string | undefined): string {
  const path = (raw ?? "/auth").replace(/\/+$/, "")
  return path.startsWith("/") ? path : `/${path}`
}

function getSessionHandle(ctx: AppContext): SessionHandle {
  const handle = (ctx as { session?: SessionHandle }).session
  if (!handle) {
    throw new Error(
      "@hyper/oauth: `ctx.session` is missing. " +
        "Fix: register `session({ secret })` from `@hyper/session` before `.use(oauth(...))`.",
    )
  }
  return handle
}

function isWrappedResult<U extends object>(
  value: OnSignInResult<U>,
): value is { readonly user: U; readonly redirectTo?: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "user" in value &&
    typeof (value as { user?: unknown }).user === "object" &&
    (value as { user?: unknown }).user !== null &&
    Object.keys(value).every((k) => k === "user" || k === "redirectTo")
  )
}

function withClearedCookie(res: Response, clearHeader: string): Response {
  res.headers.append("set-cookie", clearHeader)
  return res
}

function oauthProblem(
  status: number,
  code: string,
  message: string,
  clearHeader: string,
): Response {
  const res = Response.json({ error: { status, code, message } }, { status })
  return withClearedCookie(res, clearHeader)
}

async function exchangeCode(args: {
  readonly provider: OAuthProvider
  readonly tokenEndpoint: string
  readonly code: string
  readonly verifier: string
  readonly redirectUri: string
  readonly fetchFn: typeof fetch
}): Promise<OAuthTokens> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: args.code,
    redirect_uri: args.redirectUri,
    code_verifier: args.verifier,
  })

  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/x-www-form-urlencoded",
  }

  if (args.provider.clientAuth === "basic" && args.provider.clientSecret !== undefined) {
    const basic = Buffer.from(
      `${args.provider.clientId}:${args.provider.clientSecret}`,
      "utf8",
    ).toString("base64")
    headers.authorization = `Basic ${basic}`
  } else {
    body.set("client_id", args.provider.clientId)
    if (args.provider.clientSecret !== undefined) {
      body.set("client_secret", args.provider.clientSecret)
    }
  }

  const res = await args.fetchFn(args.tokenEndpoint, {
    method: "POST",
    headers,
    body: body.toString(),
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  })

  if (!res.ok) {
    console.error(
      `@hyper/oauth: token exchange failed for "${args.provider.id}" (HTTP ${res.status})`,
    )
    throw new HyperError({
      status: 401,
      code: "oauth_token_exchange_failed",
      message: "Sign-in could not be completed with the identity provider.",
    })
  }

  const raw = (await res.json()) as Record<string, unknown>
  if (typeof raw.error === "string") {
    console.error(`@hyper/oauth: provider "${args.provider.id}" returned error "${raw.error}"`)
    throw new HyperError({
      status: 401,
      code: "oauth_provider_error",
      message: "Sign-in was rejected by the identity provider.",
    })
  }

  if (typeof raw.access_token !== "string" || raw.access_token.length === 0) {
    throw new HyperError({
      status: 401,
      code: "oauth_invalid_token_response",
      message: "Identity provider response did not include an access token.",
    })
  }

  return {
    accessToken: raw.access_token,
    tokenType: typeof raw.token_type === "string" ? raw.token_type : "Bearer",
    ...(typeof raw.expires_in === "number" && { expiresIn: raw.expires_in }),
    ...(typeof raw.refresh_token === "string" && { refreshToken: raw.refresh_token }),
    ...(typeof raw.id_token === "string" && { idToken: raw.id_token }),
    ...(typeof raw.scope === "string" && { scope: raw.scope }),
    raw,
  }
}

/**
 * Create an OAuth 2.1 / OIDC sign-in extension backed by `@hyper/session` and `@hyper/auth`.
 *
 * Mounts:
 *   - `GET  <basePath>/:provider`           — redirects to the provider with PKCE + signed state cookie
 *   - `GET  <basePath>/:provider/callback`  — verifies state, PKCE, and ID token; rotates session
 *   - `POST <basePath>/logout`              — destroys the session
 */
export function oauth<U extends object>(config: OAuthConfig<U>): OAuthExtension<U> {
  validateOAuthSecret(config.cookieSecret, { allowShort: config.allowShortSecret ?? false })
  const baseUrl = assertSecureUrl(config.redirectBase, "redirectBase", {
    allowInsecureHttp: config.allowInsecureHttp,
  })
  if (config.providers.length === 0) {
    throw new Error("@hyper/oauth: at least one provider must be configured.")
  }

  const byId = new Map<string, OAuthProvider>()
  for (const p of config.providers) {
    if (byId.has(p.id)) {
      throw new Error(`@hyper/oauth: duplicate provider id "${p.id}".`)
    }
    byId.set(p.id, p)
  }

  const basePath = normalizeBasePath(config.basePath)
  const sessionKey = config.sessionKey ?? "user"
  const successRedirect = config.successRedirect
    ? validateRedirectTarget(config.successRedirect, "successRedirect", {
        allowInsecureHttp: config.allowInsecureHttp,
      })
    : "/"
  const errorRedirect = config.errorRedirect
    ? validateRedirectTarget(config.errorRedirect, "errorRedirect", {
        allowInsecureHttp: config.allowInsecureHttp,
      })
    : undefined
  const logoutRedirect = config.logoutRedirect
    ? validateRedirectTarget(config.logoutRedirect, "logoutRedirect", {
        allowInsecureHttp: config.allowInsecureHttp,
      })
    : undefined
  const cookieName = config.cookieName ?? "hyper.oauth"
  const ttlMs = config.transactionTtlMs ?? DEFAULT_TRANSACTION_TTL_MS
  const secureCookie = config.secureCookie ?? !isLoopbackUrl(baseUrl)
  const secretBuf = Buffer.from(config.cookieSecret, "utf8")
  const fetchFn = config.fetch ?? globalThis.fetch
  const redirectRoot = `${baseUrl.origin}${baseUrl.pathname.replace(/\/+$/, "")}`

  const secureFlag = secureCookie ? "; Secure" : ""
  const maxAgeSec = Math.max(1, Math.floor(ttlMs / 1000))
  const clearTxCookie = `${cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secureFlag}`

  const redirectUriFor = (providerId: string, override?: string): string =>
    override ?? `${redirectRoot}${basePath}/${providerId}/callback`

  const failCallback = (status: number, code: string, message: string): Response => {
    if (errorRedirect) {
      const target = errorRedirect.startsWith("/")
        ? `${errorRedirect}${errorRedirect.includes("?") ? "&" : "?"}error=${encodeURIComponent(code)}`
        : (() => {
            const u = new URL(errorRedirect)
            u.searchParams.set("error", code)
            return u.href
          })()
      const res = redirect(target, 302)
      res.headers.set("cache-control", "no-store")
      return withClearedCookie(res, clearTxCookie)
    }
    return oauthProblem(status, code, message, clearTxCookie)
  }

  const authKey = {}
  const attachAuth: AuthExtension<U> = authExtension((app) =>
    app.derive(({ ctx, req }) => {
      const existing = (ctx as { auth?: unknown }).auth
      const shared = existing instanceof RequestAuth && existing.isFrom(authKey)
      return {
        auth: shared
          ? (existing as RequestAuth<U>)
          : new RequestAuth<U>(
              {
                key: authKey,
                lookup: () => {
                  const s = (ctx as { session?: SessionHandle }).session
                  return s?.get<U>(sessionKey) ?? null
                },
              },
              req,
            ),
      }
    }),
  )

  const handleLogin = async (
    provider: OAuthProvider,
    req: Request,
    redirectUriOverride?: string,
  ): Promise<Response> => {
    const endpoints = await provider.resolveEndpoints(fetchFn)
    const { verifier, challenge } = createPkcePair()
    const state = randomToken(32)
    const nonce = randomToken(32)
    const reqUrl = new URL(req.url)
    const requestedReturnTo = reqUrl.searchParams.get("returnTo")
    const safeReturnTo = requestedReturnTo ? sanitizeReturnTo(requestedReturnTo, "") : ""
    const returnTo = safeReturnTo || undefined

    const tx = signTransaction(
      {
        provider: provider.id,
        state,
        verifier,
        nonce,
        ...(returnTo !== undefined && { returnTo }),
        exp: Date.now() + ttlMs,
      },
      secretBuf,
    )

    const authUrl = new URL(endpoints.authorizationEndpoint)
    authUrl.searchParams.set("response_type", "code")
    authUrl.searchParams.set("client_id", provider.clientId)
    authUrl.searchParams.set("redirect_uri", redirectUriFor(provider.id, redirectUriOverride))
    authUrl.searchParams.set("state", state)
    authUrl.searchParams.set("code_challenge", challenge)
    authUrl.searchParams.set("code_challenge_method", "S256")
    if (provider.scopes.length > 0) {
      authUrl.searchParams.set("scope", provider.scopes.join(" "))
    }
    if (provider.oidc) {
      authUrl.searchParams.set("nonce", nonce)
    }
    if (provider.extraParams) {
      for (const [k, v] of Object.entries(provider.extraParams)) {
        authUrl.searchParams.set(k, v)
      }
    }

    const res = redirect(authUrl.href, 302)
    res.headers.append(
      "set-cookie",
      `${cookieName}=${tx}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Lax${secureFlag}`,
    )
    res.headers.set("cache-control", "no-store")
    return res
  }

  const handleCallback = async (
    provider: OAuthProvider,
    req: Request,
    ctx: AppContext,
    redirectUriOverride?: string,
  ): Promise<Response> => {
    const sess = getSessionHandle(ctx)
    const url = new URL(req.url)
    const rawTx = readCookie(req, cookieName)
    if (!rawTx) {
      return failCallback(400, "oauth_missing_transaction", "Missing OAuth transaction cookie.")
    }

    const tx = verifyTransaction(rawTx, secretBuf)
    if (!tx || tx.provider !== provider.id) {
      return failCallback(400, "oauth_invalid_transaction", "Invalid or expired OAuth transaction.")
    }

    const providerError = url.searchParams.get("error")
    if (providerError) {
      return failCallback(401, "oauth_denied", "Sign-in was cancelled or denied.")
    }

    const state = url.searchParams.get("state")
    const code = url.searchParams.get("code")
    if (!state || !constantTimeEqual(state, tx.state)) {
      return failCallback(400, "oauth_state_mismatch", "Invalid OAuth state parameter.")
    }
    if (!code) {
      return failCallback(400, "oauth_missing_code", "Missing OAuth authorization code.")
    }

    try {
      const endpoints = await provider.resolveEndpoints(fetchFn)

      // RFC 9207: verify `iss` callback parameter when both sides carry it.
      const callbackIss = url.searchParams.get("iss")
      if (callbackIss !== null && endpoints.issuer !== undefined) {
        if (callbackIss.replace(/\/+$/, "") !== endpoints.issuer.replace(/\/+$/, "")) {
          return failCallback(400, "oauth_issuer_mismatch", "OAuth issuer mismatch.")
        }
      }

      const tokens = await exchangeCode({
        provider,
        tokenEndpoint: endpoints.tokenEndpoint,
        code,
        verifier: tx.verifier,
        redirectUri: redirectUriFor(provider.id, redirectUriOverride),
        fetchFn,
      })

      let idTokenClaims: JwtPayload | undefined
      if (provider.oidc) {
        if (!tokens.idToken) {
          return failCallback(
            401,
            "oauth_missing_id_token",
            "Identity provider did not return an ID token.",
          )
        }
        if (!endpoints.verifyIdToken) {
          return failCallback(
            500,
            "oauth_verifier_unavailable",
            "ID token verifier is not configured.",
          )
        }
        try {
          idTokenClaims = await endpoints.verifyIdToken(tokens.idToken)
        } catch (err) {
          console.error(
            `@hyper/oauth: ID token verification failed for "${provider.id}": ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
          return failCallback(401, "oauth_invalid_id_token", "Invalid ID token.")
        }
        const claimNonce = idTokenClaims.nonce
        if (typeof claimNonce !== "string" || !constantTimeEqual(claimNonce, tx.nonce)) {
          return failCallback(401, "oauth_nonce_mismatch", "ID token nonce mismatch.")
        }
      }

      const profile = await provider.loadProfile({
        tokens,
        ...(idTokenClaims !== undefined && { idTokenClaims }),
        ...(endpoints.userinfoEndpoint !== undefined && {
          userinfoEndpoint: endpoints.userinfoEndpoint,
        }),
        fetchFn,
      })

      const result = await config.onSignIn({
        provider: provider.id,
        profile,
        tokens,
        ...(idTokenClaims !== undefined && { idTokenClaims }),
        ctx,
        req,
      })

      const user = isWrappedResult(result) ? result.user : result
      if (!user || typeof user !== "object") {
        console.error(`@hyper/oauth: onSignIn returned a non-object user for "${provider.id}".`)
        return failCallback(500, "oauth_invalid_user", "Sign-in failed.")
      }

      const customRedirect = isWrappedResult(result) ? result.redirectTo : undefined
      const destination = customRedirect
        ? validateRedirectTarget(customRedirect, "redirectTo", {
            allowInsecureHttp: config.allowInsecureHttp,
          })
        : tx.returnTo
          ? sanitizeReturnTo(tx.returnTo, successRedirect)
          : successRedirect

      // Rotate session ID on login to prevent session fixation and rotate CSRF tokens.
      sess.regenerate()
      sess.set(sessionKey, user)

      const res = redirect(destination, 302)
      res.headers.set("cache-control", "no-store")
      return withClearedCookie(res, clearTxCookie)
    } catch (err) {
      if (err instanceof HyperError) {
        return failCallback(err.status, err.code ?? "oauth_error", err.message)
      }
      console.error(`@hyper/oauth: callback failed for "${provider.id}":`, err)
      return failCallback(500, "oauth_callback_failed", "Sign-in failed.")
    }
  }

  const handlers = (
    providerId: string,
    opts?: { readonly redirectUri?: string },
  ): OAuthHandlers => {
    const provider = byId.get(providerId)
    if (!provider) {
      throw new Error(`@hyper/oauth: unknown provider "${providerId}".`)
    }
    const override = opts?.redirectUri
      ? assertSecureUrl(opts.redirectUri, "redirectUri", {
          allowInsecureHttp: config.allowInsecureHttp,
        }).href
      : undefined
    return {
      login: ({ req }) => handleLogin(provider, req, override),
      callback: ({ req, ctx }) => handleCallback(provider, req, ctx, override),
    }
  }

  const ext = authExtension<U>((app) => {
    const meta = { internal: true, auth: false, authEndpoint: true }
    app.get(`${basePath}/:provider`, { meta }, async ({ params, req }) => {
      const provider = byId.get((params as { provider: string }).provider)
      if (!provider) {
        throw new HyperError({
          status: 404,
          code: "oauth_unknown_provider",
          message: "Unknown auth provider.",
        })
      }
      return handleLogin(provider, req)
    })

    app.get(`${basePath}/:provider/callback`, { meta }, async ({ params, req, ctx }) => {
      const provider = byId.get((params as { provider: string }).provider)
      if (!provider) {
        throw new HyperError({
          status: 404,
          code: "oauth_unknown_provider",
          message: "Unknown auth provider.",
        })
      }
      return handleCallback(provider, req, ctx)
    })

    app.post(`${basePath}/logout`, { meta }, ({ ctx }) => {
      const sess = getSessionHandle(ctx)
      sess.destroy()
      if (logoutRedirect) {
        return redirect(logoutRedirect, 302)
      }
      return new Response(null, { status: 204 })
    })

    return app.use(attachAuth)
  })

  return Object.assign(ext, { withAuth: attachAuth, handlers })
}
