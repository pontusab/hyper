/**
 * @hyper/clerk — puts the Clerk session on `ctx.auth`.
 *
 *   new Hyper()
 *     .use(clerk(client, { authorizedParties: ["https://example.com"] }))
 *     .get("/me", async ({ ctx }) => ({ id: (await ctx.auth.require()).userId }))
 */

import type { ClerkClient } from "@clerk/backend"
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

export interface ClerkConfig {
  /**
   * Origins of the frontends that may call this API, such as `["https://example.com"]`.
   * Required, since without it a token issued to another site on your domain would work here.
   */
  readonly authorizedParties: readonly string[]
  /** Clerk's public key in PEM format. Tokens are then verified without a network request. */
  readonly jwtKey?: string
}

/** Add `ctx.auth` from the session token in the `Authorization` header or Clerk's cookie. */
export function clerk(
  client: ClerkAuthenticator,
  config: ClerkConfig,
): AuthExtension<ClerkSession> {
  const authorizedParties = [...(config.authorizedParties ?? [])]
  if (authorizedParties.length === 0 || authorizedParties.some((origin) => !origin)) {
    throw new TypeError(
      "clerk: `authorizedParties` is empty. Why: tokens issued to other sites on your domain would be accepted. " +
        'Fix: list your frontend\'s origins, such as `["https://example.com"]`.',
    )
  }

  return authContext<ClerkSession>({
    key: client,
    async lookup(req) {
      // The body may be used up by now, and a request with a used body can't be copied.
      const state = await client.authenticateRequest(
        new Request(req.url, { method: req.method, headers: req.headers }),
        {
          authorizedParties,
          acceptsToken: "session_token",
          ...(config.jwtKey !== undefined && { jwtKey: config.jwtKey }),
        },
      )
      if (!state.isAuthenticated) return null
      // Signed out after all when the session is pending, such as when two-factor setup is required.
      const session = state.toAuth()
      return session?.userId ? (session as ClerkSession) : null
    },
  })
}
