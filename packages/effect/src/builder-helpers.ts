/**
 * Standalone option-conversion, runtime-isolation, and type-guard helpers
 * extracted from `EffectHyper` to keep the builder focused on route composition.
 */

import {
  HYPER_BUILDER_BRAND,
  type HyperApp,
  type HyperBuilderLike,
  type HyperPlugin,
  type Middleware,
  type Route,
  type RouteGroup,
  type RouteOpts,
} from "@hyper/core"
import { buildCoreEffectPlugin } from "./plugin.ts"
import type { EffectRuntimeHolder } from "./runtime.ts"
import { convertSchemaRecord, toStandardSchema } from "./schema.ts"
import type { EffectRouteOpts, SharedEffectConfig } from "./types.ts"

/** Convert `EffectRouteOpts` (allowing raw Effect Schemas) to core `RouteOpts`. */
export function convertEffectRouteOpts(
  opts: EffectRouteOpts,
  plainMws: readonly Middleware[],
): RouteOpts {
  return {
    ...(opts.params !== undefined && { params: toStandardSchema(opts.params) }),
    ...(opts.query !== undefined && { query: toStandardSchema(opts.query) }),
    ...(opts.body !== undefined && { body: toStandardSchema(opts.body) }),
    ...(opts.headers !== undefined && { headers: toStandardSchema(opts.headers) }),
    ...(opts.meta !== undefined && { meta: opts.meta }),
    ...(plainMws.length > 0 && { use: plainMws }),
    ...(opts.throws !== undefined && { throws: convertSchemaRecord(opts.throws) }),
    ...(opts.errors !== undefined && { errors: convertSchemaRecord(opts.errors) }),
  }
}

/**
 * Wrap a built `HyperApp` so `testApp(built)` / `testApp(effectHyper)` clones an isolated
 * `EffectRuntimeHolder` on `transformRoute`, while `mountSubApp(built)` (which never calls
 * `transformRoute`) still disposes the live sub-app runtime on parent shutdown.
 */
export function wrapBuiltAppForIsolation<R>(
  built: HyperApp,
  cloneHolder: () => EffectRuntimeHolder<R>,
  cloneCfg: () => SharedEffectConfig,
): HyperApp {
  return {
    fetch: built.fetch,
    routes: built.routes,
    ...(built.websocket !== undefined && { websocket: built.websocket }),
    routeList: built.routeList,
    pageList: built.pageList,
    ready: built.ready,
    dispose: built.dispose,
    [Symbol.asyncDispose]: built[Symbol.asyncDispose],
    get config() {
      const plugins = built.config.plugins
      if (!plugins || plugins.length === 0) return built.config
      return {
        ...built.config,
        plugins: plugins.map((p) =>
          p.name === "@hyper/effect" ? makeLazyClonePlugin(p, cloneHolder, cloneCfg) : p,
        ),
      }
    },
  }
}

function makeLazyClonePlugin<R>(
  original: HyperPlugin,
  cloneHolder: () => EffectRuntimeHolder<R>,
  cloneCfg: () => SharedEffectConfig,
): HyperPlugin {
  let cloned: HyperPlugin | undefined
  const ensureCloned = (): HyperPlugin => {
    return (cloned ??= buildCoreEffectPlugin(cloneHolder(), cloneCfg()))
  }
  return {
    name: original.name,
    transformRoute: (route: Route): Route => ensureCloned().transformRoute!(route),
    ...(original.build !== undefined && {
      build: async (app: HyperApp): Promise<void> => {
        await ensureCloned().build?.(app)
      },
    }),
    dispose: async (): Promise<void> => {
      await (cloned ?? original).dispose?.()
    },
  }
}

export function isRoute(x: unknown): x is Route {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof (x as Route).method === "string" &&
    typeof (x as Route).path === "string" &&
    typeof (x as Route).handler === "function" &&
    typeof (x as Route).kind === "string"
  )
}

export function isRouteGroup(x: unknown): x is RouteGroup {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof (x as RouteGroup).prefix === "string" &&
    Array.isArray((x as RouteGroup).routes)
  )
}

export function isHyperPlugin(x: unknown): x is HyperPlugin {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof (x as HyperPlugin).name === "string" &&
    !isRoute(x)
  )
}

export function isHyperBuilderLike(x: unknown): x is HyperBuilderLike {
  return (
    typeof x === "object" &&
    x !== null &&
    (x as Record<string, unknown>)[HYPER_BUILDER_BRAND] === true &&
    typeof (x as HyperBuilderLike).build === "function"
  )
}

export function collectNamespaceRoutes(ns: Record<string, unknown>, out: Route[]): void {
  for (const value of Object.values(ns)) {
    if (isRoute(value)) out.push(value)
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      collectNamespaceRoutes(value as Record<string, unknown>, out)
    }
  }
}
