/**
 * @hyper/auth — the session on `ctx.auth` and the guard for private routes.
 *
 * Providers such as `@hyper/better-auth` and `@hyper/clerk` build on it, so routes read
 * the session the same way whichever one you use. For your own provider, pass
 * `authContext()` a function that finds the session.
 */

import {
  type AppContext,
  HYPER_PLUGIN_EXTEND,
  type Hyper,
  HyperError,
  type Middleware,
} from "@hyper/core"

export interface AuthSource<S extends object> {
  /** Identifies the provider, so an app and the apps mounted in it share one lookup. */
  readonly key: object
  /** Find the session, or return `null` when signed out. The request's body may be used up. */
  readonly lookup: (req: Request) => S | null | undefined | Promise<S | null | undefined>
}

/** Adds `ctx.auth` to the app it's passed to with `.use()`. */
export interface AuthExtension<S extends object> {
  <C extends AppContext>(app: Hyper<C>): Hyper<C & { readonly auth: RequestAuth<S> }>
  readonly [HYPER_PLUGIN_EXTEND]: true
}

/** One request's session, as `ctx.auth`. Looked up when first asked for, and once at most. */
export class RequestAuth<S extends object = object> {
  readonly #source: AuthSource<S>
  readonly #req: Request
  #lookup: Promise<S | null> | undefined
  #current: S | null = null

  constructor(source: AuthSource<S>, req: Request) {
    this.#source = source
    this.#req = req
  }

  /** The session if it was already looked up, without looking it up. For logs and error reports. */
  get current(): S | null {
    return this.#current
  }

  /** The session, or `null` when signed out. */
  session(): Promise<S | null> {
    this.#lookup ??= this.#load()
    return this.#lookup
  }

  /** The session. Responds with `401` when signed out. */
  async require(): Promise<S> {
    const session = await this.session()
    if (session === null) {
      throw new HyperError({
        status: 401,
        code: "unauthenticated",
        message: "Sign in to continue.",
      })
    }
    return session
  }

  isFrom(key: object): boolean {
    return this.#source.key === key
  }

  async #load(): Promise<S | null> {
    this.#current = (await this.#source.lookup(this.#req)) || null
    return this.#current
  }
}

/** Add `ctx.auth`, backed by `source`. */
export function authContext<S extends object>(source: AuthSource<S>): AuthExtension<S> {
  return authExtension((app) =>
    app.derive(({ ctx, req }) => {
      const existing = (ctx as { auth?: unknown }).auth
      const shared = existing instanceof RequestAuth && existing.isFrom(source.key)
      return { auth: shared ? (existing as RequestAuth<S>) : new RequestAuth(source, req) }
    }),
  )
}

/** Mark a function as an extension, for providers that also add routes. */
export function authExtension<S extends object>(
  apply: <C extends AppContext>(app: Hyper<C>) => Hyper<C & { readonly auth: RequestAuth<S> }>,
): AuthExtension<S> {
  return Object.assign(apply, { [HYPER_PLUGIN_EXTEND]: true as const })
}

/** Middleware that responds with `401` unless the caller is signed in. */
export function requireSession(): Middleware {
  const mw: Middleware = async ({ ctx, next }) => {
    const auth = (ctx as { auth?: unknown }).auth
    if (!(auth instanceof RequestAuth)) {
      throw new Error(
        "requireSession: `ctx.auth` is missing. Fix: add your auth provider to the app first, such as `.use(betterAuth(auth))`.",
      )
    }
    await auth.require()
    return next()
  }
  ;(mw as { __hyperTag?: string }).__hyperTag = "@hyper/auth"
  return mw
}
