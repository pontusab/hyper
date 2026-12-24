/**
 * OpenID Connect Discovery 1.0 client with in-memory TTL caching and
 * lazily compiled JWKS ID-token verification via `@hyper/auth-jwt`.
 */

import { type JwksVerifier, compileJwksVerifier } from "@hyper/auth-jwt"
import { assertSecureUrl } from "./crypto.ts"

export interface OidcDiscoveryDocument {
  readonly issuer: string
  readonly authorization_endpoint: string
  readonly token_endpoint: string
  readonly jwks_uri: string
  readonly userinfo_endpoint?: string
}

export interface DiscoveryClient {
  load(): Promise<{
    readonly doc: OidcDiscoveryDocument
    readonly verifier: JwksVerifier
  }>
}

const DEFAULT_DISCOVERY_TTL_MS = 10 * 60_000
const DEFAULT_FETCH_TIMEOUT_MS = 5_000

export function createDiscoveryClient(opts: {
  readonly issuer: string
  readonly clientId: string
  readonly fetchFn: typeof fetch
  readonly allowInsecureHttp?: boolean | undefined
  /**
   * Allow Microsoft Entra ID's multi-tenant issuer template
   * (`https://login.microsoftonline.com/{tenantid}/v2.0`), validating each
   * ID token's `iss` against its own `tid` claim.
   */
  readonly multiTenantTemplate?: string | undefined
  readonly ttlMs?: number
}): DiscoveryClient {
  const issuerUrl = assertSecureUrl(opts.issuer, "issuer", {
    allowInsecureHttp: opts.allowInsecureHttp,
  })
  const expectedIssuer = issuerUrl.href.replace(/\/+$/, "")
  const discoveryUrl = `${expectedIssuer}/.well-known/openid-configuration`
  const ttlMs = opts.ttlMs ?? DEFAULT_DISCOVERY_TTL_MS

  let cached: { readonly doc: OidcDiscoveryDocument; readonly verifier: JwksVerifier } | null = null
  let expiresAt = Number.NEGATIVE_INFINITY
  let inFlight: Promise<{
    readonly doc: OidcDiscoveryDocument
    readonly verifier: JwksVerifier
  }> | null = null

  const refresh = async () => {
    const res = await opts.fetchFn(discoveryUrl, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) {
      throw new Error(`OIDC discovery failed (${res.status}) for ${expectedIssuer}`)
    }
    const parsed = (await res.json()) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`OIDC discovery document is not a JSON object for ${expectedIssuer}`)
    }
    const raw = parsed as Record<string, unknown>
    if (
      typeof raw.issuer !== "string" ||
      typeof raw.authorization_endpoint !== "string" ||
      typeof raw.token_endpoint !== "string" ||
      typeof raw.jwks_uri !== "string"
    ) {
      throw new Error(`OIDC discovery document missing required endpoints for ${expectedIssuer}`)
    }

    // OIDC Discovery 1.0 §4.3: returned `issuer` MUST match the requested issuer
    // (or the exact multi-tenant issuer template when explicitly enabled).
    const normalizedReturned = raw.issuer.replace(/\/+$/, "")
    const expectedTemplate = opts.multiTenantTemplate?.replace(/\/+$/, "")
    const matchesExpected =
      normalizedReturned === expectedIssuer ||
      (expectedTemplate !== undefined && normalizedReturned === expectedTemplate)
    if (!matchesExpected) {
      throw new Error(
        `OIDC discovery issuer mismatch: expected "${expectedIssuer}", got "${raw.issuer}"`,
      )
    }

    // Validate all discovered endpoint URLs against HTTPS policy.
    assertSecureUrl(raw.authorization_endpoint, "authorization_endpoint", {
      allowInsecureHttp: opts.allowInsecureHttp,
    })
    assertSecureUrl(raw.token_endpoint, "token_endpoint", {
      allowInsecureHttp: opts.allowInsecureHttp,
    })
    assertSecureUrl(raw.jwks_uri, "jwks_uri", {
      allowInsecureHttp: opts.allowInsecureHttp,
    })
    if (typeof raw.userinfo_endpoint === "string") {
      assertSecureUrl(raw.userinfo_endpoint, "userinfo_endpoint", {
        allowInsecureHttp: opts.allowInsecureHttp,
      })
    }

    const doc: OidcDiscoveryDocument = {
      issuer: raw.issuer,
      authorization_endpoint: raw.authorization_endpoint,
      token_endpoint: raw.token_endpoint,
      jwks_uri: raw.jwks_uri,
      ...(typeof raw.userinfo_endpoint === "string" && {
        userinfo_endpoint: raw.userinfo_endpoint,
      }),
    }

    const verifier = compileJwksVerifier({
      jwksUrl: doc.jwks_uri,
      ...(expectedTemplate === undefined && { issuer: doc.issuer }),
      audience: opts.clientId,
    })

    cached = { doc, verifier }
    expiresAt = Date.now() + ttlMs
    return cached
  }

  return {
    async load() {
      if (cached !== null && Date.now() < expiresAt) return cached
      inFlight ??= refresh().finally(() => {
        inFlight = null
      })
      return inFlight
    },
  }
}
