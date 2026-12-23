/**
 * Sub-app composition for `Hyper.use(subApp)`.
 *
 * Keeps mounted sub-apps fail-closed: root-only config (`env`, `security`,
 * app-wide plugin hooks) throws at mount time instead of being silently dropped,
 * while scoped `.derive()`, `.decorate()`, plugin `dispose`, and per-route
 * plugin hooks (`before`, `after`, `onError`) are preserved on every mounted route.
 */

import { currentEnv } from "./env.ts"
import { type Middleware, applyMiddleware } from "./middleware.ts"
import { coerce } from "./response.ts"
import { isThenable } from "./standard-schema.ts"
import type {
  AppContext,
  DecorateFactory,
  DeriveFactory,
  HandlerReturn,
  HyperApp,
  HyperPlugin,
  Route,
} from "./types.ts"

export interface MountedSubApp {
  readonly routes: Route[]
  readonly decorators: DecorateFactory[]
  readonly disposePlugins: HyperPlugin[]
}

/**
 * Validate a built sub-app and lower its routes, derives, decorators, and
 * scoped plugin hooks into artifacts the parent `Hyper` instance can attach.
 */
export function mountSubApp(
  built: HyperApp,
  parentPrefix: string,
  parentMiddleware: readonly Middleware[],
  joinPaths: (prefix: string, rest: string) => string,
): MountedSubApp {
  const subCfg = built.__config

  if (subCfg.env !== undefined) {
    throw new Error(
      "Hyper.use: mounted sub-app declares `env`, which only runs on the root app. " +
        "Why: silently dropping it leaves env unvalidated and `useEnv()` empty. " +
        "Fix: declare `env` on the root app instead.",
    )
  }
  if (subCfg.security && Object.keys(subCfg.security).length > 0) {
    throw new Error(
      "Hyper.use: mounted sub-app overrides `security`, which only applies to the root app. " +
        "Why: silently dropping security overrides can weaken protection without warning. " +
        "Fix: configure `security` on the root app instead.",
    )
  }
  if (subCfg.formatError !== undefined) {
    throw new Error(
      "Hyper.use: mounted sub-app sets `formatError`, which only applies to the root app. " +
        "Why: error formatting is app-wide and silently dropping it would change wire responses without warning. " +
        "Fix: configure `formatError` on the root app instead.",
    )
  }
  if (subCfg.websocket !== undefined) {
    throw new Error(
      "Hyper.use: mounted sub-app sets `websocket` server limits, which only apply to the root app. " +
        "Why: `Bun.serve({ websocket })` options are server-wide. " +
        "Fix: configure `websocket` options on the root app (`.ws()` routes themselves mount normally on sub-apps).",
    )
  }

  const scopedPlugins: HyperPlugin[] = []
  const disposePlugins: HyperPlugin[] = []
  for (const p of subCfg.plugins ?? []) {
    const appWide: string[] = []
    if (p.request?.preRoute) appWide.push("request.preRoute")
    if (p.request?.onNotFound) appWide.push("request.onNotFound")
    if (p.request?.onResponse) appWide.push("request.onResponse")
    if (p.context) appWide.push("context")
    if (p.build) appWide.push("build")
    if (appWide.length > 0) {
      throw new Error(
        `Hyper.use: mounted sub-app has plugin "${p.name}" with app-wide hooks (${appWide.join(", ")}). ` +
          "Why: silently dropping them disables protection such as webhook checks, CORS, or CSP, and they can't be scoped to a mounted prefix. " +
          `Fix: register "${p.name}" on the root app instead.`,
      )
    }
    if (p.dispose) {
      disposePlugins.push({ name: p.name, dispose: p.dispose })
    }
    if (p.request?.before || p.request?.after || p.request?.onError) {
      scopedPlugins.push(p)
    }
  }

  const decorators = subCfg.decorate && subCfg.decorate.length > 0 ? [...subCfg.decorate] : []
  const subDerives = subCfg.derive ?? []
  const deriveMw = subDerives.length > 0 ? wrapSubDerives(subDerives) : null

  const routes: Route[] = []
  for (const r of built.routeList) {
    const combined = joinPaths(parentPrefix, r.path)
    const prefixedRoute = combined === r.path ? r : { ...r, path: combined }
    const subWrappers: Middleware[] = []
    if (deriveMw !== null) subWrappers.push(deriveMw)
    for (const p of scopedPlugins) {
      subWrappers.push(wrapSubPluginHooks(p, prefixedRoute))
    }
    const wrapped = subWrappers.length > 0 ? applyMiddleware(r, subWrappers, combined) : r
    routes.push(applyMiddleware(wrapped, parentMiddleware, combined))
  }

  return { routes, decorators, disposePlugins }
}

function copyOwnProps(target: Record<string, unknown>, source: Record<string, unknown>): void {
  const keys = Object.keys(source)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!
    target[k] = source[k]
  }
}

function wrapSubDerives(derives: readonly DeriveFactory[]): Middleware {
  const mw: Middleware = ({ req, ctx, next }) => {
    const env = currentEnv()
    const target = ctx as unknown as Record<string, unknown>
    for (let i = 0; i < derives.length; i++) {
      const added = derives[i]!({ ctx, env, req })
      if (isThenable<unknown>(added)) {
        return finishSubDerives(added, derives, i + 1, target, ctx, env, req, next)
      }
      if (added && typeof added === "object") {
        copyOwnProps(target, added as Record<string, unknown>)
      }
    }
    return next()
  }
  ;(mw as { __hyperTag?: string }).__hyperTag = "@hyper/core:derive"
  return mw
}

async function finishSubDerives(
  first: PromiseLike<unknown>,
  derives: readonly DeriveFactory[],
  startIndex: number,
  target: Record<string, unknown>,
  ctx: AppContext,
  env: Record<string, unknown>,
  req: Request,
  next: () => HandlerReturn | Promise<HandlerReturn>,
): Promise<HandlerReturn> {
  const firstVal = await first
  if (firstVal && typeof firstVal === "object") {
    copyOwnProps(target, firstVal as Record<string, unknown>)
  }
  for (let i = startIndex; i < derives.length; i++) {
    const added = await derives[i]!({ ctx, env, req })
    if (added && typeof added === "object") {
      copyOwnProps(target, added as Record<string, unknown>)
    }
  }
  return next()
}

function wrapSubPluginHooks(plugin: HyperPlugin, baseRoute: Route): Middleware {
  const before = plugin.request?.before
  const after = plugin.request?.after
  const onError = plugin.request?.onError

  const runError = (
    req: Request,
    ctx: AppContext,
    error: unknown,
    route: Route,
  ): Promise<never> | never => {
    if (!onError) throw error
    try {
      const r = onError({ req, ctx, error, route })
      if (isThenable(r)) {
        return Promise.resolve(r).then(
          () => {
            throw error
          },
          (hookError) => {
            console.error("hyper: onError hook failed", hookError)
            throw error
          },
        )
      }
    } catch (hookError) {
      console.error("hyper: onError hook failed", hookError)
    }
    throw error
  }

  const finish = (
    req: Request,
    ctx: AppContext,
    out: HandlerReturn,
    route: Route,
  ): HandlerReturn | Promise<HandlerReturn> => {
    if (!after) return out
    const res = out instanceof Response ? out : coerce(out, false)
    const r = after({ req, ctx, res, route })
    return isThenable(r) ? Promise.resolve(r).then(() => res) : res
  }

  const mw: Middleware = ({ req, ctx, path, next }) => {
    const route = path === baseRoute.path ? baseRoute : { ...baseRoute, path }
    const invokeNext = (): HandlerReturn | Promise<HandlerReturn> => {
      let out: HandlerReturn | Promise<HandlerReturn>
      try {
        out = next()
      } catch (error) {
        return runError(req, ctx, error, route)
      }
      if (isThenable<HandlerReturn>(out)) {
        return Promise.resolve(out)
          .then((v) => finish(req, ctx, v, route))
          .catch((error) => runError(req, ctx, error, route))
      }
      try {
        const done = finish(req, ctx, out, route)
        if (isThenable<HandlerReturn>(done)) {
          return Promise.resolve(done).catch((error) => runError(req, ctx, error, route))
        }
        return done
      } catch (error) {
        return runError(req, ctx, error, route)
      }
    }

    if (!before) return invokeNext()
    try {
      const b = before({ req, ctx, route })
      if (isThenable(b)) {
        return Promise.resolve(b).then(
          () => invokeNext(),
          (error) => runError(req, ctx, error, route),
        )
      }
    } catch (error) {
      return runError(req, ctx, error, route)
    }
    return invokeNext()
  }
  ;(mw as { __hyperTag?: string }).__hyperTag = plugin.name
  return mw
}
