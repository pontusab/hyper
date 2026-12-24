/** Scoped Effect server lifecycle primitives (`serveEffect`, `serverLayer`). */

import type { ListenOptions } from "@hyper/core"
import type { Server } from "bun"
import { Effect, Layer, type Scope } from "effect"
import { HyperServer } from "./services.ts"
import type { ServeEffectTarget } from "./types.ts"

export { HyperServer }

/** Run a `Hyper` or satisfied `EffectHyper` server as a scoped Effect resource. */
export function serveEffect(
  target: ServeEffectTarget,
  portOrOpts?: number | ListenOptions,
): Effect.Effect<Server<unknown> | undefined, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync(() => {
      target.listen(portOrOpts)
      return target.server
    }),
    () => Effect.promise(() => target.close(true)),
  )
}

/** Expose a `Hyper` or satisfied `EffectHyper` server as a composable `Layer<HyperServer>`. */
export function serverLayer(
  target: ServeEffectTarget,
  portOrOpts?: number | ListenOptions,
): Layer.Layer<HyperServer, never, never> {
  return Layer.effect(HyperServer, serveEffect(target, portOrOpts))
}
