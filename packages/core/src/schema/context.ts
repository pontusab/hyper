/**
 * Static context decoration (`decorate`) and per-request derivation (`derive`)
 * exposed as stateless, composable `HyperPlugin`s.
 */

import type { HyperPlugin } from "../runtime/plugins.ts"
import type { AppContext } from "../types.ts"

export type DecorateFactory<Env = unknown, Added = unknown> = (env: Env) => Added | Promise<Added>

export type DeriveFactory<
  Env = unknown,
  CtxIn extends AppContext = AppContext,
  Added = unknown,
> = (args: {
  readonly ctx: CtxIn
  readonly env: Env
  readonly req: Request
}) => Added | Promise<Added>

/**
 * Create a scoped plugin that constructs static context values once at boot.
 * Any returned object implementing `Symbol.asyncDispose` / `Symbol.dispose` is
 * tracked per-app instance and torn down on `dispose()`.
 */
export function decorate<Env = unknown, Added extends object = object>(
  factory: DecorateFactory<Env, Added>,
): HyperPlugin {
  return {
    name: "@hyper/core:decorate",
    scope: "scoped",
    async context(env) {
      const added = await factory(env as Env)
      return added && typeof added === "object" ? added : {}
    },
  }
}

/**
 * Create a scoped plugin that derives per-request context values after decorators
 * and before route handlers.
 */
export function derive<
  Env = unknown,
  CtxIn extends AppContext = AppContext,
  Added extends object = object,
>(factory: DeriveFactory<Env, CtxIn, Added>): HyperPlugin {
  return {
    name: "@hyper/core:derive",
    scope: "scoped",
    derive(args) {
      return factory(args as { readonly ctx: CtxIn; readonly env: Env; readonly req: Request })
    },
  }
}
