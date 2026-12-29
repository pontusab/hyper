/**
 * @hyper/better-auth — mounts Better Auth and puts its typed session on `ctx.auth`.
 *
 *   new Hyper()
 *     .use(betterAuth(auth))
 *     .get("/me", async ({ ctx }) => ({ user: (await ctx.auth.require()).user }))
 */

import { type AuthExtension, authContext, authExtension } from "@hyper/auth"
import { type ClientIpOptions, clientIp, deriveRequest } from "@hyper/core"

export { requireSession } from "@hyper/auth"

/** The parts of a `betterAuth()` instance used here. */
export interface BetterAuthInstance {
  readonly handler: (req: Request) => Promise<Response>
  readonly options: object
  readonly api: {
    readonly getSession: (args: { headers: Headers }) => Promise<unknown>
  }
  readonly $Infer: { readonly Session: { readonly user: unknown; readonly session: unknown } }
}

/** `{ user, session }` for this instance, including fields from your config and plugins. */
export type SessionOf<A extends BetterAuthInstance> = A["$Infer"]["Session"]

export interface BetterAuthConfig {
  /**
   * How to find the caller's address behind a proxy. Better Auth rate limits by it. By
   * default it's the socket address, and `X-Forwarded-For` from the client is dropped.
   */
  readonly clientIp?: ClientIpOptions
}

/**
 * Serve Better Auth's routes (`/api/auth/*` unless you set `basePath`) and add `ctx.auth`.
 * Use it on the root app, before the routes that read `ctx.auth`.
 */
export function betterAuth<A extends BetterAuthInstance>(
  auth: A,
  config: BetterAuthConfig = {},
): AuthExtension<SessionOf<A>> {
  const base = basePathOf(auth)

  const handle = ({ req }: { req: Request }): Promise<Response> => {
    const headers = new Headers(req.headers)
    // Better Auth trusts this header, and a client can put any address in it.
    const ip = clientIp(req, config.clientIp)
    if (ip === null) headers.delete("x-forwarded-for")
    else headers.set("x-forwarded-for", ip)
    return auth.handler(deriveRequest(req, { headers }))
  }

  return authExtension((app) => {
    const path = `${withoutPrefix(base, app.prefix)}/*`
    const meta = { internal: true }
    app.get(path, { meta }, handle)
    app.post(path, { meta, rawBody: true }, handle)
    return app.use(withAuth(auth))
  })
}

/** Add `ctx.auth` without the sign-in routes, for typing a sub-app in its own file. */
export function withAuth<A extends BetterAuthInstance>(auth: A): AuthExtension<SessionOf<A>> {
  return authContext<SessionOf<A>>({
    key: auth,
    async lookup(req) {
      const found = (await auth.api.getSession({ headers: req.headers })) as SessionOf<A> | null
      return found?.user && found.session ? found : null
    },
  })
}

/** Where Better Auth expects its routes. A path in `baseURL` wins over `basePath`, as it does there. */
function basePathOf(auth: BetterAuthInstance): string {
  const { baseURL = process.env.BETTER_AUTH_URL, basePath = "/api/auth" } = auth.options as {
    readonly baseURL?: unknown
    readonly basePath?: string
  }
  const fromUrl = typeof baseURL === "string" && baseURL ? new URL(baseURL).pathname : "/"
  const path = (fromUrl === "/" ? basePath : fromUrl).replace(/\/+$/, "")
  return path.startsWith("/") ? path : `/${path}`
}

function withoutPrefix(base: string, prefix: string): string {
  if (prefix === "") return base
  if (base.startsWith(`${prefix}/`)) return base.slice(prefix.length)
  throw new Error(
    `betterAuth: the app's prefix is "${prefix}", but Better Auth serves "${base}". ` +
      `Why: its routes would all be 404. Fix: set \`basePath: "${prefix}${base}"\` in Better Auth, or use it on an app without a prefix.`,
  )
}
