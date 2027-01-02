/**
 * @hyper/clerk — puts the Clerk session on `ctx.auth`.
 *
 *   new Hyper()
 *     .use(clerk(client, { authorizedParties: ["https://example.com"] }))
 *     .get("/me", async ({ ctx }) => ({ id: (await ctx.auth.require()).userId }))
 */

import type { ClerkClient, MachineAuthObject } from "@clerk/backend"
import { type AuthExtension, authContext } from "@hyper/auth"

export { requireSession } from "@hyper/auth"

/** From `createClerkClient()`. */
export type ClerkAuthenticator = Pick<ClerkClient, "authenticateRequest">

type State = Awaited<ReturnType<ClerkClient["authenticateRequest"]>>

/** `userId`, `orgId`, `has()`, and the rest of Clerk's signed-in auth object. */
export type ClerkSession = Extract<
  ReturnType<Extract<State, { isAuthenticated: true }>["toAuth"]>,
  { readonly userId: string }
>

/** A caller signed in with an OAuth access token: its `clientId`, `scopes`, and `userId`. */
export type ClerkOAuthSession = Extract<
  MachineAuthObject<"oauth_token">,
  { readonly isAuthenticated: true }
>

/** The session of a browser using a session token, or of a CLI using an OAuth access token. */
export type ClerkAuth = ClerkSession | ClerkOAuthSession

export interface ClerkConfig {
  /**
   * Origins of the frontends that may call this API, such as `["https://example.com"]`.
   * Required, since without it a token issued to another site on your domain would work here.
   */
  readonly authorizedParties: readonly string[]
  /** Clerk's public key in PEM format. Tokens are then verified without a network request. */
  readonly jwtKey?: string
  /**
   * Client IDs of the OAuth apps whose access tokens this API accepts, such as `["oauthapp_abc123"]`.
   * OAuth tokens are how CLIs and MCP clients sign in, and only listed apps are accepted.
   * Leave it unset to accept session tokens only.
   */
  readonly oauthClientIds?: readonly string[]
  /**
   * The audience your API expects on OAuth access tokens, such as `"https://api.example.com"`.
   * Required when `oauthClientIds` is set. Without it, Clerk does not check the token audience,
   * so a token minted for another service would be accepted here.
   */
  readonly oauthAudience?: string | readonly string[]
}

/** Add `ctx.auth` from the session token in the `Authorization` header or Clerk's cookie. */
export function clerk(
  client: ClerkAuthenticator,
  config: ClerkConfig & { readonly oauthClientIds?: undefined },
): AuthExtension<ClerkSession>
/** Add `ctx.auth` from an OAuth access token of a listed app, or a session token, or Clerk's cookie. */
export function clerk(client: ClerkAuthenticator, config: ClerkConfig): AuthExtension<ClerkAuth>
export function clerk(
  client: ClerkAuthenticator,
  config: ClerkConfig,
): AuthExtension<ClerkSession> | AuthExtension<ClerkAuth> {
  const authorizedParties = [...(config.authorizedParties ?? [])]
  if (authorizedParties.length === 0 || authorizedParties.some((origin) => !origin)) {
    throw new TypeError(
      "clerk: `authorizedParties` is empty. Why: tokens issued to other sites on your domain would be accepted. " +
        'Fix: list your frontend\'s origins, such as `["https://example.com"]`.',
    )
  }

  const oauthClientIds = config.oauthClientIds
  const oauthClientIdsSet = oauthClientIds === undefined ? null : oauthClientIdSet(oauthClientIds)
  const oauthAudience =
    oauthClientIdsSet === null
      ? oauthAudienceOption(config.oauthAudience, false)
      : oauthAudienceOption(config.oauthAudience, true)

  // A key of its own, so two policies on the same client never share a cached lookup.
  const policyKey = {}
  return authContext<ClerkAuth>({
    key: policyKey,
    async lookup(req) {
      // The body may be used up by now, and a request with a used body can't be copied.
      const sessionReq = new Request(req.url, { method: req.method, headers: req.headers })

      const bearerToken =
        oauthClientIdsSet === null ? null : extractBearerToken(req.headers.get("authorization"))
      if (oauthClientIdsSet !== null && oauthAudience !== undefined && bearerToken !== null) {
        // Clerk reads only a header that starts with `Bearer`, so OAuth clients get the exact casing.
        const headers = new Headers(sessionReq.headers)
        headers.set("authorization", `Bearer ${bearerToken}`)
        // OAuth tokens are issued to OAuth apps, not to frontend origins, so there are no authorized parties here.
        const oauthState = await client.authenticateRequest(
          new Request(req.url, { method: req.method, headers }),
          {
            acceptsToken: "oauth_token",
            audience: oauthAudience,
            ...(config.jwtKey !== undefined && { jwtKey: config.jwtKey }),
          },
        )
        // A verified token from another app, or one without a user, is refused here rather than retried.
        if (oauthState.isAuthenticated) {
          const auth = oauthState.toAuth()
          if (auth.tokenType !== "oauth_token") return null
          if (typeof auth.userId !== "string" || auth.userId.length === 0) return null
          if (typeof auth.clientId !== "string" || !oauthClientIdsSet.has(auth.clientId))
            return null
          return auth
        }
      }

      const state = await client.authenticateRequest(sessionReq, {
        authorizedParties,
        acceptsToken: "session_token",
        ...(config.jwtKey !== undefined && { jwtKey: config.jwtKey }),
      })
      if (!state.isAuthenticated) return null
      // Signed out after all when the session is pending, such as when two-factor setup is required.
      const session = state.toAuth()
      return session?.userId ? session : null
    },
  })
}

const BEARER_TOKEN = /^bearer[ \t]+(\S+)$/i

/** The token in a bearer `Authorization` header, in any casing, or `null` when the header is unusable. */
function extractBearerToken(header: string | null): string | null {
  if (header === null) return null
  return BEARER_TOKEN.exec(header.trim())?.[1] ?? null
}

/** The allowlisted OAuth client IDs, trimmed. Refuses an empty or blank entry at boot. */
function oauthClientIdSet(clientIds: readonly string[]): ReadonlySet<string> {
  const ids: string[] = []
  for (const id of clientIds) {
    if (typeof id !== "string" || id.trim().length === 0) throw emptyOAuthClientIds()
    ids.push(id.trim())
  }
  if (ids.length === 0) throw emptyOAuthClientIds()
  return new Set(ids)
}

function emptyOAuthClientIds(): TypeError {
  return new TypeError(
    "clerk: `oauthClientIds` is empty. Why: an OAuth token is only accepted from a listed app, so an empty list " +
      "refuses every OAuth caller. " +
      'Fix: list the client IDs of your OAuth apps, such as `["oauthapp_abc123"]`, or leave the option unset.',
  )
}

/** The audience to verify OAuth tokens against, trimmed. Required when OAuth is enabled. */
function oauthAudienceOption(
  audience: string | readonly string[] | undefined,
  oauthEnabled: boolean,
): string | string[] | undefined {
  if (!oauthEnabled) {
    if (audience !== undefined) {
      throw new TypeError(
        "clerk: `oauthAudience` is set without `oauthClientIds`. Why: the audience only applies to OAuth tokens, " +
          "which are refused when no client IDs are listed. " +
          "Fix: list the calling OAuth apps in `oauthClientIds`, or remove `oauthAudience`.",
      )
    }
    return undefined
  }
  if (audience === undefined) throw missingOAuthAudience()
  if (typeof audience === "string") {
    const trimmed = audience.trim()
    if (trimmed.length === 0) throw emptyOAuthAudience()
    return trimmed
  }
  const values: string[] = []
  for (const value of audience) {
    if (typeof value !== "string" || value.trim().length === 0) throw emptyOAuthAudience()
    values.push(value.trim())
  }
  if (values.length === 0) throw emptyOAuthAudience()
  return values
}

function missingOAuthAudience(): TypeError {
  return new TypeError(
    "clerk: `oauthAudience` is missing. Why: without it, Clerk does not check the token audience, " +
      "so a token minted for another service would be accepted here. " +
      'Fix: pass the audience your API expects, such as `"https://api.example.com"`.',
  )
}

function emptyOAuthAudience(): TypeError {
  return new TypeError(
    "clerk: `oauthAudience` is empty. Why: an empty audience refuses every OAuth token, including your own. " +
      'Fix: pass the audience your API expects, such as `"https://api.example.com"`.',
  )
}
