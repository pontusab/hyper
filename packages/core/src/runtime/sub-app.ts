/**
 * Fail-closed sub-app mounting for `Hyper.use(prefix, subApp)`.
 *
 * Root-only configuration (`defineEnv()`, `security`, `formatError`, `websocket`,
 * app-wide plugin hooks) throws at mount time rather than being silently dropped,
 * while scoped `decorate()`, `derive()`, plugin `dispose`, and per-route hooks
 * (`before`, `after`, `onError`) stay strictly isolated to the mounted prefix.
 */

import { coerce } from "../http/response.ts"
import { currentEnv } from "../schema/env.ts"
import { isThenable } from "../schema/standard.ts"
import type { AppContext, HandlerReturn, HyperApp, PageEntry, Route } from "../types.ts"
import { type Middleware, applyMiddleware, tagMiddleware } from "./middleware.ts"
import {
  type HyperPlugin,
  type PluginDeriveFn,
  collectContextDisposers,
  runDisposers,
} from "./plugins.ts"

export interface MountedSubApp {
  readonly routes: Route[]
  readonly pages: PageEntry[]
  readonly rootPlugins: HyperPlugin[]
}

export function mountSubApp(
  built: HyperApp,
  parentPrefix: string,
  parentMiddleware: readonly Middleware[],
  joinPaths: (prefix: string, rest: string) => string,
): MountedSubApp {
  const subCfg = built.config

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
  if (subCfg.validationErrorStatus !== undefined || subCfg.onValidationError !== undefined) {
    throw new Error(
      "Hyper.use: mounted sub-app sets `validationErrorStatus` or `onValidationError`, which only applies to the root app. " +
        "Why: silently dropping validation error handling would change wire responses and logging without warning. " +
        "Fix: configure it on the root app (or use per-route `meta.validationErrorStatus`).",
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
  const scopedDecorators: HyperPlugin[] = []
  const subDerives: PluginDeriveFn[] = []
  const rootPlugins: HyperPlugin[] = []

  for (const p of subCfg.plugins ?? []) {
    if (p.loadEnv !== undefined) {
      throw new Error(
        "Hyper.use: mounted sub-app declares `env`, which only runs on the root app. " +
          "Why: silently dropping it leaves env unvalidated and `useEnv()` empty. " +
          "Fix: declare `env` on the root app instead.",
      )
    }

    const appWide: string[] = []
    if (p.request?.preRoute) appWide.push("request.preRoute")
    if (p.request?.onNotFound) appWide.push("request.onNotFound")
    if (p.request?.onResponse) appWide.push("request.onResponse")
    if (p.context && p.scope !== "scoped") appWide.push("context")
    if (p.build) appWide.push("build")
    if (appWide.length > 0 || p.scope === "root") {
      throw new Error(
        `Hyper.use: mounted sub-app has plugin "${p.name}" with app-wide hooks (${appWide.join(", ") || "root"}). ` +
          "Why: silently dropping them disables protection such as webhook checks, CORS, or CSP, and they can't be scoped to a mounted prefix. " +
          `Fix: register "${p.name}" on the root app instead.`,
      )
    }

    if (p.scope === "scoped" && p.context) {
      // Keep sub-app `decorate()` isolated to this sub-app's routes while still booting/disposing with parent.
      scopedDecorators.push(p)
      if (p.dispose) rootPlugins.push({ name: p.name, dispose: p.dispose })
    } else if (p.dispose) {
      rootPlugins.push({ name: p.name, dispose: p.dispose })
    }

    if (p.derive) subDerives.push(p.derive)
    if (p.request?.before || p.request?.after || p.request?.onError) {
      scopedPlugins.push(p)
    }
  }

  let decorateMw: Middleware | null = null
  if (scopedDecorators.length > 0) {
    const subStaticCtx: Record<string, unknown> = {}
    const subDisposers: Array<() => PromiseLike<void> | void> = []
    rootPlugins.push({
      name: "@hyper/core:sub-app-decorate",
      scope: "scoped",
      async context(env) {
        try {
          for (const dp of scopedDecorators) {
            const added = await dp.context!(env)
            if (added && typeof added === "object") {
              Object.assign(subStaticCtx, added)
              collectContextDisposers(added, subDisposers)
            }
          }
        } catch (err) {
          await runDisposers(subDisposers)
          subDisposers.length = 0
          throw err
        }
        return {}
      },
      async dispose() {
        await runDisposers(subDisposers)
        subDisposers.length = 0
      },
    })
    decorateMw = wrapSubDecorate(subStaticCtx)
  }

  const deriveMw = subDerives.length > 0 ? wrapSubDerives(subDerives) : null
  const rootWildMethods = new Set<string>()
  if (parentPrefix !== "") {
    for (const r of built.routeList) {
      if (r.path === "/*") rootWildMethods.add(r.method)
    }
  }

  const routes: Route[] = []
  for (const r of built.routeList) {
    const combined = joinPaths(parentPrefix, r.path)
    const prefixedRoute = combined === r.path ? r : { ...r, path: combined }
    const subWrappers: Middleware[] = []
    if (decorateMw !== null) subWrappers.push(decorateMw)
    if (deriveMw !== null) subWrappers.push(deriveMw)
    for (const p of scopedPlugins) {
      subWrappers.push(wrapSubPluginHooks(p, prefixedRoute))
    }
    const wrapped = subWrappers.length > 0 ? applyMiddleware(r, subWrappers, combined) : r
    routes.push(applyMiddleware(wrapped, parentMiddleware, combined))
    if (
      r.path === "/" &&
      combined !== "/" &&
      !combined.endsWith("/") &&
      rootWildMethods.has(r.method)
    ) {
      const trailingPath = `${combined}/`
      const trailingWrapped =
        subWrappers.length > 0 ? applyMiddleware(r, subWrappers, trailingPath) : r
      routes.push(applyMiddleware(trailingWrapped, parentMiddleware, trailingPath))
    }
  }

  const pages: PageEntry[] = []
  if (built.pageList.length > 0) {
    if (parentMiddleware.length > 0 || scopedPlugins.length > 0 || subDerives.length > 0) {
      throw new Error(
        "Hyper.use: mounted sub-app contains `.page()` entries under active middleware, scoped hooks, or `derive()`. " +
          "Why: Bun `HTMLBundle` pages execute natively in `Bun.serve` and cannot run Hyper request middleware. " +
          "Fix: mount `.page()` entries outside auth/middleware scopes and authenticate API calls under `/api/*`.",
      )
    }
    for (const p of built.pageList) {
      pages.push({
        path: joinPaths(parentPrefix, p.path),
        bundle: p.bundle,
        ...(p.runtime !== undefined && { runtime: p.runtime }),
      })
    }
  }

  return { routes, pages, rootPlugins }
}

function wrapSubDecorate(subStaticCtx: Record<string, unknown>): Middleware {
  const mw: Middleware = ({ ctx, next }) => {
    Object.assign(ctx as unknown as Record<string, unknown>, subStaticCtx)
    return next()
  }
  return tagMiddleware(mw, "@hyper/core:decorate")
}

function wrapSubDerives(derives: readonly PluginDeriveFn[]): Middleware {
  const mw: Middleware = ({ req, ctx, next }) => {
    const env = currentEnv()
    const target = ctx as unknown as Record<string, unknown>
    for (let i = 0; i < derives.length; i++) {
      const added = derives[i]!({ ctx, env, req })
      if (isThenable<object>(added)) {
        return finishSubDerives(added, derives, i + 1, target, ctx, env, req, next)
      }
      if (added && typeof added === "object") Object.assign(target, added)
    }
    return next()
  }
  return tagMiddleware(mw, "@hyper/core:derive")
}

async function finishSubDerives(
  first: PromiseLike<object>,
  derives: readonly PluginDeriveFn[],
  startIndex: number,
  target: Record<string, unknown>,
  ctx: AppContext,
  env: Record<string, unknown>,
  req: Request,
  next: () => HandlerReturn | Promise<HandlerReturn>,
): Promise<HandlerReturn> {
  const firstVal = await first
  if (firstVal && typeof firstVal === "object") Object.assign(target, firstVal)
  for (let i = startIndex; i < derives.length; i++) {
    const added = await derives[i]!({ ctx, env, req })
    if (added && typeof added === "object") Object.assign(target, added)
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
    const res = out instanceof Response ? out : coerce(out)
    const r = after({ req, ctx, res, route })
    return isThenable(r) ? Promise.resolve(r).then(() => res) : res
  }

  const mw: Middleware = ({ req, ctx, params, path, next }) => {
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
      const b = before({ req, ctx, route, params })
      if (b instanceof Response) return b
      if (isThenable(b)) {
        return Promise.resolve(b).then(
          (short) => (short instanceof Response ? short : invokeNext()),
          (error) => runError(req, ctx, error, route),
        )
      }
    } catch (error) {
      return runError(req, ctx, error, route)
    }
    return invokeNext()
  }
  return tagMiddleware(mw, plugin.name)
}
