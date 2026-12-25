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
import { type AppContext, HyperError, redirect, timingSafeEqualStr } from "@hyper/core"
import type { SessionHandle } from "@hyper/session"
import {
  assertSecureUrl,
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
  clearHeader?: string,
): Response {
  const res = Response.json({ error: { status, code, message } }, { status })
  return clearHeader ? withClearedCookie(res, clearHeader) : res
}

interface CompiledOAuthRuntime<U extends object> {
  readonly basePath: string
  readonly sessionKey: string
  readonly successRedirect: string
  readonly errorRedirect: string | undefined
  readonly cookieName: string
  readonly ttlMs: number
  readonly maxAgeSec: number
  readonly secureFlag: string
  readonly clearTxCookie: string
  readonly secretBuf: Buffer
  readonly fetchFn: typeof fetch
  readonly redirectRoot: string
  readonly allowInsecureHttp: boolean | undefined
  readonly onSignIn: OAuthConfig<U>["onSignIn"]
}

function redirectUriFor<U extends object>(
  rt: CompiledOAuthRuntime<U>,
  providerId: string,
  override?: string,
): string {
  return override ?? `${rt.redirectRoot}${rt.basePath}/${providerId}/callback`
}

function failCallback<U extends object>(
  rt: CompiledOAuthRuntime<U>,
  status: number,
  code: string,
  message: string,
  opts?: { readonly clearCookie?: boolean },
): Response {
  const shouldClear = opts?.clearCookie ?? true
  if (rt.errorRedirect) {
    const target = rt.errorRedirect.startsWith("/")
      ? (() => {
          const u = new URL(rt.errorRedirect, "https://hyper.invalid")
          u.searchParams.set("error", code)
          return `${u.pathname}${u.search}${u.hash}`
        })()
      : (() => {
          const u = new URL(rt.errorRedirect)
          u.searchParams.set("error", code)
          return u.href
        })()
    const res = redirect(target, 302)
    res.headers.set("cache-control", "no-store")
    return shouldClear ? withClearedCookie(res, rt.clearTxCookie) : res
  }
  return oauthProblem(status, code, message, shouldClear ? rt.clearTxCookie : undefined)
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
    redirect: "error",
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

  const parsed = (await res.json()) as unknown
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HyperError({
      status: 401,
      code: "oauth_invalid_token_response",
      message: "Identity provider returned an invalid token response.",
    })
  }
  const raw = parsed as Record<string, unknown>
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

async function handleLogin<U extends object>(
  rt: CompiledOAuthRuntime<U>,
  provider: OAuthProvider,
  req: Request,
  redirectUriOverride?: string,
): Promise<Response> {
  const endpoints = await provider.resolveEndpoints(rt.fetchFn)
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
      exp: Date.now() + rt.ttlMs,
    },
    rt.secretBuf,
  )

  const authUrl = new URL(endpoints.authorizationEndpoint)
  // Apply provider extraParams first so protocol-mandated params cannot be overridden.
  if (provider.extraParams) {
    for (const [k, v] of Object.entries(provider.extraParams)) {
      authUrl.searchParams.set(k, v)
    }
  }
  authUrl.searchParams.set("response_type", "code")
  authUrl.searchParams.set("client_id", provider.clientId)
  authUrl.searchParams.set("redirect_uri", redirectUriFor(rt, provider.id, redirectUriOverride))
  authUrl.searchParams.set("state", state)
  authUrl.searchParams.set("code_challenge", challenge)
  authUrl.searchParams.set("code_challenge_method", "S256")
  if (provider.scopes.length > 0) {
    authUrl.searchParams.set("scope", provider.scopes.join(" "))
  }
  if (provider.oidc) {
    authUrl.searchParams.set("nonce", nonce)
  }

  const res = redirect(authUrl.href, 302)
  res.headers.append(
    "set-cookie",
    `${rt.cookieName}=${tx}; Path=/; Max-Age=${rt.maxAgeSec}; HttpOnly; SameSite=Lax${rt.secureFlag}`,
  )
  res.headers.set("cache-control", "no-store")
  return res
}

async function handleCallback<U extends object>(
  rt: CompiledOAuthRuntime<U>,
  provider: OAuthProvider,
  req: Request,
  ctx: AppContext,
  redirectUriOverride?: string,
): Promise<Response> {
  const sess = getSessionHandle(ctx)
  const url = new URL(req.url)
  const rawTx = readCookie(req, rt.cookieName)
  if (!rawTx) {
    return failCallback(rt, 400, "oauth_missing_transaction", "Missing OAuth transaction cookie.")
  }

  const tx = verifyTransaction(rawTx, rt.secretBuf)
  if (!tx) {
    return failCallback(
      rt,
      400,
      "oauth_invalid_transaction",
      "Invalid or expired OAuth transaction.",
    )
  }
  if (tx.provider !== provider.id) {
    return failCallback(
      rt,
      400,
      "oauth_invalid_transaction",
      "Invalid or expired OAuth transaction.",
      { clearCookie: false },
    )
  }

  // Verify `state` before acting on `?error=` or clearing the transaction cookie so an
  // attacker cannot abort an in-flight login via forged callback redirects.
  const state = url.searchParams.get("state")
  const providerError = url.searchParams.get("error")
  if (!state || !timingSafeEqualStr(state, tx.state)) {
    return failCallback(rt, 400, "oauth_state_mismatch", "Invalid OAuth state parameter.", {
      clearCookie: false,
    })
  }

  if (providerError) {
    return failCallback(rt, 401, "oauth_denied", "Sign-in was cancelled or denied.")
  }

  const code = url.searchParams.get("code")
  if (!code) {
    return failCallback(rt, 400, "oauth_missing_code", "Missing OAuth authorization code.")
  }

  try {
    const endpoints = await provider.resolveEndpoints(rt.fetchFn)

    // RFC 9207: verify `iss` callback parameter when both sides carry it.
    const callbackIss = url.searchParams.get("iss")
    if (callbackIss !== null && endpoints.issuer !== undefined) {
      if (callbackIss.replace(/\/+$/, "") !== endpoints.issuer.replace(/\/+$/, "")) {
        return failCallback(rt, 400, "oauth_issuer_mismatch", "OAuth issuer mismatch.")
      }
    }

    const tokens = await exchangeCode({
      provider,
      tokenEndpoint: endpoints.tokenEndpoint,
      code,
      verifier: tx.verifier,
      redirectUri: redirectUriFor(rt, provider.id, redirectUriOverride),
      fetchFn: rt.fetchFn,
    })

    let idTokenClaims: JwtPayload | undefined
    if (provider.oidc) {
      if (!tokens.idToken) {
        return failCallback(
          rt,
          401,
          "oauth_missing_id_token",
          "Identity provider did not return an ID token.",
        )
      }
      if (!endpoints.verifyIdToken) {
        return failCallback(
          rt,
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
        return failCallback(rt, 401, "oauth_invalid_id_token", "Invalid ID token.")
      }
      const claimNonce = idTokenClaims.nonce
      if (typeof claimNonce !== "string" || !timingSafeEqualStr(claimNonce, tx.nonce)) {
        return failCallback(rt, 401, "oauth_nonce_mismatch", "ID token nonce mismatch.")
      }
    }

    const profile = await provider.loadProfile({
      tokens,
      ...(idTokenClaims !== undefined && { idTokenClaims }),
      ...(endpoints.userinfoEndpoint !== undefined && {
        userinfoEndpoint: endpoints.userinfoEndpoint,
      }),
      fetchFn: rt.fetchFn,
    })

    const result = await rt.onSignIn({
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
      return failCallback(rt, 500, "oauth_invalid_user", "Sign-in failed.")
    }

    const customRedirect = isWrappedResult(result) ? result.redirectTo : undefined
    const destination = customRedirect
      ? validateRedirectTarget(customRedirect, "redirectTo", {
          allowInsecureHttp: rt.allowInsecureHttp,
        })
      : tx.returnTo
        ? sanitizeReturnTo(tx.returnTo, rt.successRedirect)
        : rt.successRedirect

    // Rotate session ID on login to prevent session fixation and rotate CSRF tokens.
    sess.regenerate()
    sess.set(rt.sessionKey, user)

    const res = redirect(destination, 302)
    res.headers.set("cache-control", "no-store")
    return withClearedCookie(res, rt.clearTxCookie)
  } catch (err) {
    if (err instanceof HyperError) {
      return failCallback(rt, err.status, err.code ?? "oauth_error", err.message)
    }
    console.error(`@hyper/oauth: callback failed for "${provider.id}":`, err)
    return failCallback(rt, 500, "oauth_callback_failed", "Sign-in failed.")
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
  const secureFlag = secureCookie ? "; Secure" : ""

  const rt: CompiledOAuthRuntime<U> = {
    basePath,
    sessionKey,
    successRedirect,
    errorRedirect,
    cookieName,
    ttlMs,
    maxAgeSec: Math.max(1, Math.floor(ttlMs / 1000)),
    secureFlag,
    clearTxCookie: `${cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secureFlag}`,
    secretBuf: Buffer.from(config.cookieSecret, "utf8"),
    fetchFn: config.fetch ?? globalThis.fetch,
    redirectRoot: `${baseUrl.origin}${baseUrl.pathname.replace(/\/+$/, "")}`,
    allowInsecureHttp: config.allowInsecureHttp,
    onSignIn: config.onSignIn,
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
      login: ({ req }) => handleLogin(rt, provider, req, override),
      callback: ({ req, ctx }) => handleCallback(rt, provider, req, ctx, override),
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
      return handleLogin(rt, provider, req)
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
      return handleCallback(rt, provider, req, ctx)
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
