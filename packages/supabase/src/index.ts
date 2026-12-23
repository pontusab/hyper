/**
 * @hyper/supabase — Supabase Auth on `ctx.auth` and signed database webhooks.
 *
 *   new Hyper()
 *     .use(supabaseAuth(supabase))
 *     .get("/me", async ({ ctx }) => ({ id: (await ctx.auth.require()).userId }))
 */

import { type AuthExtension, authContext } from "@hyper/auth"
import type { Hyper } from "@hyper/core"
import { type WebhookEvent, type WebhookHandlers, webhookEvents } from "@hyper/webhook"
import type { SupabaseClient } from "@supabase/supabase-js"

export { requireSession } from "@hyper/auth"

/** Verified claims returned by `supabase.auth.getClaims()`. */
export type SupabaseJwtClaims = NonNullable<
  Awaited<ReturnType<SupabaseClient["auth"]["getClaims"]>>["data"]
>["claims"]

/** Authenticated Supabase user derived from a verified JWT on `ctx.auth`. */
export interface SupabaseSession {
  readonly userId: string
  readonly email?: string
  readonly role?: string
  readonly sessionId?: string
  readonly claims: SupabaseJwtClaims
  readonly token: string
}

/** The subset of `createClient()` used for JWT verification. */
export type SupabaseAuthenticator = {
  readonly auth: Pick<SupabaseClient["auth"], "getClaims">
}

export interface SupabaseAuthConfig {
  /**
   * Custom token extractor. By default reads `Authorization: Bearer <token>`.
   * Return `null` or `undefined` when no token is present.
   */
  readonly getToken?: (req: Request) => string | null | undefined
  /**
   * Optional static JWKS passed straight to `supabase.auth.getClaims(token, { jwks })`
   * to verify tokens without fetching `/.well-known/jwks.json`.
   */
  readonly jwks?: NonNullable<Parameters<SupabaseClient["auth"]["getClaims"]>[1]>["jwks"]
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization")
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

/**
 * Add `ctx.auth` verified via `supabase.auth.getClaims()`.
 * Uses Supabase's cached JWKS for asymmetric JWTs without a per-request network round-trip.
 */
export function supabaseAuth(
  client: SupabaseAuthenticator,
  config: SupabaseAuthConfig = {},
): AuthExtension<SupabaseSession> {
  const extract = config.getToken ?? bearerToken
  const claimOptions = config.jwks ? { jwks: config.jwks } : undefined

  return authContext<SupabaseSession>({
    key: client,
    async lookup(req) {
      const token = extract(req)
      if (!token) return null
      const { data, error } = await client.auth.getClaims(token, claimOptions)
      if (error || !data?.claims || typeof data.claims.sub !== "string" || !data.claims.sub) {
        return null
      }
      const { claims } = data
      const email = typeof claims.email === "string" ? claims.email : undefined
      const role = typeof claims.role === "string" ? claims.role : undefined
      const sessionId = typeof claims.session_id === "string" ? claims.session_id : undefined
      return {
        userId: claims.sub,
        ...(email !== undefined && { email }),
        ...(role !== undefined && { role }),
        ...(sessionId !== undefined && { sessionId }),
        claims,
        token,
      }
    },
  })
}

/** Payload sent by Supabase Database Webhooks (`INSERT`, `UPDATE`, `DELETE`). */
export interface SupabaseDatabaseEvent<
  R extends Record<string, unknown> = Record<string, unknown>,
> extends WebhookEvent {
  readonly type: "INSERT" | "UPDATE" | "DELETE"
  readonly table: string
  readonly schema: string
  readonly record: R | null
  readonly old_record: R | null
}

export interface SupabaseWebhookConfig<E extends WebhookEvent = SupabaseDatabaseEvent> {
  /** Signing secret from Supabase (`v1,whsec_…` or `whsec_…`), or several while rotating. */
  readonly secret: string | readonly string[]
  /** Route path. Default: `"/webhooks/supabase"`. */
  readonly path?: string
  /** Handlers keyed by event `type` (`INSERT`, `UPDATE`, `DELETE`, or custom hook type). */
  readonly on: WebhookHandlers<E>
  /** How old a delivery may be, in seconds. Default: 300. */
  readonly toleranceSec?: number
  /** Largest payload read before checking the signature. Default: 1 MiB. */
  readonly maxBytes?: number
}

/**
 * Signed `POST` webhook router for Supabase Database Webhooks and Auth Hooks.
 * Verifies Standard Webhooks signatures (`v1,whsec_…` supported) before dispatching handlers.
 */
export function supabaseWebhook<E extends WebhookEvent = SupabaseDatabaseEvent>(
  config: SupabaseWebhookConfig<E>,
): Hyper {
  return webhookEvents<E>({
    path: config.path ?? "/webhooks/supabase",
    secret: config.secret,
    on: config.on,
    ...(config.toleranceSec !== undefined && { toleranceSec: config.toleranceSec }),
    ...(config.maxBytes !== undefined && { maxBytes: config.maxBytes }),
  })
}
