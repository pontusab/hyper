/**
 * OAuth 2.1 & OpenID Connect provider definitions and zero-dependency presets.
 *
 *   - `oidc()`          — any OpenID Connect Discovery 1.0 provider (Auth0, Okta, Cognito, Keycloak, …)
 *   - `google()`        — Google OIDC (`client_secret_post` so `GOCSPX-` secrets work out of the box)
 *   - `github()`        — GitHub OAuth 2.0 + primary verified email lookup
 *   - `microsoft()`     — Microsoft Entra ID OIDC
 *   - `discord()`       — Discord OAuth 2.0
 *   - `linear()`        — Linear OAuth 2.0
 *   - `oauthProvider()` — custom OAuth 2.0 provider
 */

import type { JwtPayload } from "@hyper/auth-jwt"
import { assertSecureUrl } from "./crypto.ts"
import { type DiscoveryClient, createDiscoveryClient } from "./discovery.ts"

export interface OAuthTokens {
  readonly accessToken: string
  readonly tokenType: string
  readonly expiresIn?: number
  readonly refreshToken?: string
  readonly idToken?: string
  readonly scope?: string
  readonly raw: Readonly<Record<string, unknown>>
}

export interface OAuthProfile {
  /** Stable provider-scoped subject identifier (`sub` in OIDC, user ID in OAuth 2.0). */
  readonly sub: string
  readonly email?: string
  readonly emailVerified?: boolean
  readonly name?: string
  readonly picture?: string
  readonly raw: Readonly<Record<string, unknown>>
}

export interface ResolvedEndpoints {
  readonly authorizationEndpoint: string
  readonly tokenEndpoint: string
  readonly userinfoEndpoint?: string
  readonly issuer?: string
  readonly verifyIdToken?: (idToken: string) => Promise<JwtPayload>
}

export interface OAuthProvider {
  readonly id: string
  readonly clientId: string
  readonly clientSecret?: string
  readonly scopes: readonly string[]
  readonly clientAuth: "post" | "basic"
  readonly oidc: boolean
  readonly extraParams?: Readonly<Record<string, string>>
  resolveEndpoints(fetchFn: typeof fetch): Promise<ResolvedEndpoints>
  loadProfile(args: {
    readonly tokens: OAuthTokens
    readonly idTokenClaims?: JwtPayload
    readonly userinfoEndpoint?: string
    readonly fetchFn: typeof fetch
  }): Promise<OAuthProfile>
}

export interface OidcProviderConfig {
  /** URL segment for this provider (e.g. `"okta"`, `"google"`). */
  readonly id: string
  /** OIDC issuer URL (discovery loads `<issuer>/.well-known/openid-configuration`). */
  readonly issuer: string
  readonly clientId: string
  readonly clientSecret?: string
  /** Default: `["openid", "email", "profile"]`. */
  readonly scopes?: readonly string[]
  /** Token endpoint auth method. Default: `"post"`. */
  readonly clientAuth?: "post" | "basic"
  /** Extra query parameters sent to the authorization endpoint (e.g. `prompt: "consent"`). */
  readonly extraParams?: Readonly<Record<string, string>>
  /** Allow `http://` discovery/endpoints for non-loopback local test fixtures. Default: false. */
  readonly allowInsecureHttp?: boolean
  /**
   * Internal / Entra ID multi-tenant issuer template containing `{tenantid}`.
   * When set, `id_token.iss` must equal this template with `{tenantid}` replaced by `id_token.tid`.
   */
  readonly multiTenantTemplate?: string
  /**
   * Optional validator for the `tid` claim on multi-tenant OIDC ID tokens
   * (used by `microsoft()` to enforce `consumers` vs `organizations` tenant classes).
   */
  readonly validateTenantId?: (tid: string) => boolean
}

export interface PresetProviderConfig {
  readonly clientId: string
  readonly clientSecret?: string
  readonly scopes?: readonly string[]
  readonly extraParams?: Readonly<Record<string, string>>
}

export interface CustomOAuthProviderConfig {
  readonly id: string
  readonly authorizeUrl: string
  readonly tokenUrl: string
  readonly userinfoUrl?: string
  readonly clientId: string
  readonly clientSecret?: string
  readonly scopes?: readonly string[]
  readonly clientAuth?: "post" | "basic"
  readonly extraParams?: Readonly<Record<string, string>>
  readonly allowInsecureHttp?: boolean
  readonly loadProfile: OAuthProvider["loadProfile"]
}

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]*$/
const FETCH_TIMEOUT_MS = 5_000

function assertProviderId(id: string): void {
  if (!PROVIDER_ID_RE.test(id)) {
    throw new Error(
      `@hyper/oauth: provider id "${id}" must match ${PROVIDER_ID_RE} (lowercase letters, digits, hyphens, underscores).`,
    )
  }
}

function profileFromClaims(claims: Record<string, unknown>): OAuthProfile {
  if (typeof claims.sub !== "string" || claims.sub.length === 0) {
    throw new Error("@hyper/oauth: provider response is missing a `sub` claim.")
  }
  return {
    sub: claims.sub,
    ...(typeof claims.email === "string" && { email: claims.email }),
    ...(typeof claims.email_verified === "boolean" && { emailVerified: claims.email_verified }),
    ...(typeof claims.name === "string" && { name: claims.name }),
    ...(typeof claims.picture === "string" && { picture: claims.picture }),
    raw: claims,
  }
}

async function fetchJson(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<Record<string, unknown>> {
  const res = await fetchFn(url, {
    headers: { accept: "application/json", ...headers },
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) {
    throw new Error(`upstream ${url} responded with HTTP ${res.status}`)
  }
  const data = (await res.json()) as unknown
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`upstream ${url} returned a non-object JSON payload`)
  }
  return data as Record<string, unknown>
}

const TENANT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MULTI_TENANT_MICROSOFT = new Set(["common", "organizations", "consumers"])
const MSA_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad"

/** Generic OpenID Connect Discovery 1.0 provider (verifies ID tokens via JWKS). */
export function oidc(config: OidcProviderConfig): OAuthProvider {
  assertProviderId(config.id)
  assertSecureUrl(config.issuer, `provider "${config.id}" issuer`, {
    allowInsecureHttp: config.allowInsecureHttp,
  })
  const scopes = config.scopes ?? ["openid", "email", "profile"]
  const isOidc = scopes.includes("openid")
  const multiTenantTemplate = config.multiTenantTemplate
  const validateTenantId = config.validateTenantId

  let discovery: DiscoveryClient | null = null

  return {
    id: config.id,
    clientId: config.clientId,
    ...(config.clientSecret !== undefined && { clientSecret: config.clientSecret }),
    scopes,
    clientAuth: config.clientAuth ?? "post",
    oidc: isOidc,
    ...(config.extraParams !== undefined && { extraParams: config.extraParams }),
    async resolveEndpoints(fetchFn) {
      discovery ??= createDiscoveryClient({
        issuer: config.issuer,
        clientId: config.clientId,
        fetchFn,
        allowInsecureHttp: config.allowInsecureHttp,
        multiTenantTemplate,
      })
      const { doc, verifier } = await discovery.load()
      return {
        authorizationEndpoint: doc.authorization_endpoint,
        tokenEndpoint: doc.token_endpoint,
        ...(doc.userinfo_endpoint !== undefined && { userinfoEndpoint: doc.userinfo_endpoint }),
        ...(multiTenantTemplate === undefined && { issuer: doc.issuer }),
        async verifyIdToken(idToken) {
          const verified = await verifier.verify(idToken)
          if (multiTenantTemplate !== undefined) {
            const tid = verified.payload.tid
            if (typeof tid !== "string" || !TENANT_ID_RE.test(tid)) {
              throw new Error("multi-tenant ID token missing valid `tid` claim")
            }
            if (validateTenantId !== undefined && !validateTenantId(tid)) {
              throw new Error(`multi-tenant ID token tenant "${tid}" is not permitted`)
            }
            const expectedIss = multiTenantTemplate.replace("{tenantid}", tid)
            if (verified.payload.iss !== expectedIss) {
              throw new Error(`multi-tenant issuer mismatch: expected "${expectedIss}"`)
            }
          }
          return verified.payload
        },
      }
    },
    async loadProfile({ tokens, idTokenClaims, userinfoEndpoint, fetchFn }) {
      const base: Record<string, unknown> = idTokenClaims ? { ...idTokenClaims } : {}
      const hasBaseSub = typeof base.sub === "string" && base.sub.length > 0
      if (userinfoEndpoint && (!base.email || !base.name)) {
        let info: Record<string, unknown> | undefined
        try {
          info = await fetchJson(fetchFn, userinfoEndpoint, {
            authorization: `Bearer ${tokens.accessToken}`,
          })
        } catch (err) {
          if (!hasBaseSub) throw err
        }
        if (info !== undefined) {
          // OIDC Core §5.3.4: UserInfo MUST include `sub` and it MUST match ID token `sub`.
          if (hasBaseSub) {
            if (typeof info.sub !== "string" || info.sub !== base.sub) {
              throw new Error("OIDC userinfo `sub` did not match ID token `sub`.")
            }
          } else if (typeof info.sub === "string" && info.sub.length > 0) {
            base.sub = info.sub
          }
          // Merge only allow-listed missing profile fields without overwriting ID-token claims.
          if (base.email === undefined && typeof info.email === "string") {
            base.email = info.email
            if (base.email_verified === undefined && typeof info.email_verified === "boolean") {
              base.email_verified = info.email_verified
            }
          } else if (
            base.email !== undefined &&
            base.email_verified === undefined &&
            (info.email === undefined || info.email === base.email) &&
            typeof info.email_verified === "boolean"
          ) {
            base.email_verified = info.email_verified
          }
          if (base.name === undefined && typeof info.name === "string") {
            base.name = info.name
          }
          if (base.picture === undefined && typeof info.picture === "string") {
            base.picture = info.picture
          }
        }
      }
      return profileFromClaims(base)
    },
  }
}

/** Custom non-OIDC OAuth 2.0 provider. */
export function oauthProvider(config: CustomOAuthProviderConfig): OAuthProvider {
  assertProviderId(config.id)
  const authorizeUrl = assertSecureUrl(
    config.authorizeUrl,
    `provider "${config.id}" authorizeUrl`,
    {
      allowInsecureHttp: config.allowInsecureHttp,
    },
  ).href
  const tokenUrl = assertSecureUrl(config.tokenUrl, `provider "${config.id}" tokenUrl`, {
    allowInsecureHttp: config.allowInsecureHttp,
  }).href
  const userinfoUrl = config.userinfoUrl
    ? assertSecureUrl(config.userinfoUrl, `provider "${config.id}" userinfoUrl`, {
        allowInsecureHttp: config.allowInsecureHttp,
      }).href
    : undefined

  return {
    id: config.id,
    clientId: config.clientId,
    ...(config.clientSecret !== undefined && { clientSecret: config.clientSecret }),
    scopes: config.scopes ?? [],
    clientAuth: config.clientAuth ?? "post",
    oidc: false,
    ...(config.extraParams !== undefined && { extraParams: config.extraParams }),
    async resolveEndpoints() {
      return {
        authorizationEndpoint: authorizeUrl,
        tokenEndpoint: tokenUrl,
        ...(userinfoUrl !== undefined && { userinfoEndpoint: userinfoUrl }),
      }
    },
    loadProfile: config.loadProfile,
  }
}

/** Google OpenID Connect preset. Uses `client_secret_post` so `GOCSPX-` secrets work reliably. */
export function google(config: PresetProviderConfig): OAuthProvider {
  return oidc({
    id: "google",
    issuer: "https://accounts.google.com",
    clientId: config.clientId,
    ...(config.clientSecret !== undefined && { clientSecret: config.clientSecret }),
    scopes: config.scopes ?? ["openid", "email", "profile"],
    clientAuth: "post",
    ...(config.extraParams !== undefined && { extraParams: config.extraParams }),
  })
}

/** Microsoft Entra ID OpenID Connect preset (`tenant` defaults to `"common"`). */
export function microsoft(
  config: PresetProviderConfig & { readonly tenant?: string },
): OAuthProvider {
  const tenant = config.tenant ?? "common"
  const isMultiTenant = MULTI_TENANT_MICROSOFT.has(tenant)
  const validateTenantId =
    tenant === "consumers"
      ? (tid: string) => tid.toLowerCase() === MSA_TENANT_ID
      : tenant === "organizations"
        ? (tid: string) => tid.toLowerCase() !== MSA_TENANT_ID
        : undefined
  return oidc({
    id: "microsoft",
    issuer: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/v2.0`,
    ...(isMultiTenant && {
      multiTenantTemplate: "https://login.microsoftonline.com/{tenantid}/v2.0",
    }),
    ...(validateTenantId !== undefined && { validateTenantId }),
    clientId: config.clientId,
    ...(config.clientSecret !== undefined && { clientSecret: config.clientSecret }),
    scopes: config.scopes ?? ["openid", "email", "profile"],
    clientAuth: "post",
    ...(config.extraParams !== undefined && { extraParams: config.extraParams }),
  })
}

/** GitHub OAuth 2.0 preset (loads profile + primary verified email when `user:email` is requested). */
export function github(config: PresetProviderConfig): OAuthProvider {
  const scopes = config.scopes ?? ["read:user", "user:email"]
  return oauthProvider({
    id: "github",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    userinfoUrl: "https://api.github.com/user",
    clientId: config.clientId,
    ...(config.clientSecret !== undefined && { clientSecret: config.clientSecret }),
    scopes,
    clientAuth: "post",
    ...(config.extraParams !== undefined && { extraParams: config.extraParams }),
    async loadProfile({ tokens, fetchFn }) {
      const headers = {
        authorization: `Bearer ${tokens.accessToken}`,
        "user-agent": "hyper-oauth",
      }
      const user = await fetchJson(fetchFn, "https://api.github.com/user", headers)
      const sub = user.id !== undefined ? String(user.id) : ""
      if (!sub) throw new Error("@hyper/oauth: GitHub profile missing `id`.")

      let email = typeof user.email === "string" ? user.email : undefined
      let emailVerified: boolean | undefined

      if (!email && scopes.includes("user:email")) {
        const res = await fetchFn("https://api.github.com/user/emails", {
          headers: { accept: "application/json", ...headers },
          redirect: "error",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
        if (res.ok) {
          const parsed = (await res.json()) as unknown
          if (Array.isArray(parsed)) {
            const emails = parsed.filter(
              (
                e,
              ): e is {
                readonly email?: string
                readonly primary?: boolean
                readonly verified?: boolean
              } => e !== null && typeof e === "object" && !Array.isArray(e),
            )
            const primary =
              emails.find((e) => e.primary === true && e.verified === true) ??
              emails.find((e) => e.verified === true)
            if (typeof primary?.email === "string" && primary.email.length > 0) {
              email = primary.email
              emailVerified = true
            }
          }
        }
      }

      return {
        sub,
        ...(email !== undefined && { email }),
        ...(emailVerified !== undefined && { emailVerified }),
        ...(typeof user.name === "string"
          ? { name: user.name }
          : typeof user.login === "string"
            ? { name: user.login }
            : {}),
        ...(typeof user.avatar_url === "string" && { picture: user.avatar_url }),
        raw: user,
      }
    },
  })
}

/** Discord OAuth 2.0 preset. */
export function discord(config: PresetProviderConfig): OAuthProvider {
  return oauthProvider({
    id: "discord",
    authorizeUrl: "https://discord.com/oauth2/authorize",
    tokenUrl: "https://discord.com/api/oauth2/token",
    userinfoUrl: "https://discord.com/api/users/@me",
    clientId: config.clientId,
    ...(config.clientSecret !== undefined && { clientSecret: config.clientSecret }),
    scopes: config.scopes ?? ["identify", "email"],
    clientAuth: "post",
    ...(config.extraParams !== undefined && { extraParams: config.extraParams }),
    async loadProfile({ tokens, fetchFn }) {
      const user = await fetchJson(fetchFn, "https://discord.com/api/users/@me", {
        authorization: `Bearer ${tokens.accessToken}`,
      })
      if (typeof user.id !== "string" || !user.id) {
        throw new Error("@hyper/oauth: Discord profile missing `id`.")
      }
      const avatar =
        typeof user.avatar === "string"
          ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`
          : undefined
      return {
        sub: user.id,
        ...(typeof user.email === "string" && { email: user.email }),
        ...(typeof user.verified === "boolean" && { emailVerified: user.verified }),
        ...(typeof user.global_name === "string"
          ? { name: user.global_name }
          : typeof user.username === "string"
            ? { name: user.username }
            : {}),
        ...(avatar !== undefined && { picture: avatar }),
        raw: user,
      }
    },
  })
}

/** Linear OAuth 2.0 preset. */
export function linear(config: PresetProviderConfig): OAuthProvider {
  return oauthProvider({
    id: "linear",
    authorizeUrl: "https://linear.app/oauth/authorize",
    tokenUrl: "https://api.linear.app/oauth/token",
    clientId: config.clientId,
    ...(config.clientSecret !== undefined && { clientSecret: config.clientSecret }),
    scopes: config.scopes ?? ["read"],
    clientAuth: "post",
    ...(config.extraParams !== undefined && { extraParams: config.extraParams }),
    async loadProfile({ tokens, fetchFn }) {
      const res = await fetchFn("https://api.linear.app/graphql", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.accessToken}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ query: "{ viewer { id email name avatarUrl } }" }),
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`Linear GraphQL responded with HTTP ${res.status}`)
      const parsed = (await res.json()) as unknown
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("@hyper/oauth: Linear GraphQL returned a non-object JSON payload.")
      }
      const data = (parsed as Record<string, unknown>).data
      const rawViewer =
        data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>).viewer
          : undefined
      if (!rawViewer || typeof rawViewer !== "object" || Array.isArray(rawViewer)) {
        throw new Error("@hyper/oauth: Linear viewer payload missing `id`.")
      }
      const viewer = rawViewer as Record<string, unknown>
      if (typeof viewer.id !== "string" || viewer.id.length === 0) {
        throw new Error("@hyper/oauth: Linear viewer payload missing `id`.")
      }
      return {
        sub: viewer.id,
        ...(typeof viewer.email === "string" && { email: viewer.email }),
        ...(typeof viewer.name === "string" && { name: viewer.name }),
        ...(typeof viewer.avatarUrl === "string" && { picture: viewer.avatarUrl }),
        raw: viewer,
      }
    },
  })
}
