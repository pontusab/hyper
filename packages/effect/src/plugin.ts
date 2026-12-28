/** `@hyper/effect` plugin (`effectPlugin`), `hyperEffect()` factory, and core route transformation. */

import {
  type AppContext,
  HYPER_PLUGIN_EXTEND,
  type HandlerReturn,
  Hyper,
  type HyperPlugin,
  type InternalHandlerCtx,
  type Route,
  type RouteHandler,
  type RouteMap,
} from "@hyper/core"
import { Effect, type Layer, type ManagedRuntime, type Scope } from "effect"
import { EffectHyper } from "./hyper.ts"
import {
  type ActiveEffectEnv,
  EffectRuntimeHolder,
  type RunEffectOptions,
  getActiveEffectEnv,
  getActiveFiberContext,
  getEffectRouteMeta,
  mergeRunOpts,
  runEffectFast,
  runEffectWithContext,
  runEffectWithMergedHolder,
  setActiveEffectEnv,
  setEffectRouteMeta,
} from "./runtime.ts"
import type {
  EffectPlugin,
  EffectPluginOptions,
  HyperEffectOptions,
  SharedEffectConfig,
} from "./types.ts"

export function makeRunOpts(cfg: SharedEffectConfig, routePath: string): RunEffectOptions {
  return {
    errors: cfg.errorMap,
    get onError() {
      return cfg.onError
    },
    get onDefect() {
      return cfg.onDefect
    },
    provideRequestContext: cfg.provideRequestContext,
    interruptOnAbort: cfg.interruptOnAbort,
    trace: cfg.trace,
    scoped: cfg.scoped,
    routePath,
  }
}

export function cloneEffectConfig(cfg: SharedEffectConfig): SharedEffectConfig {
  return {
    ...cfg,
    errorMap: { ...cfg.errorMap },
  }
}

function snapshotScopedOverrides(cfg: SharedEffectConfig): Partial<RunEffectOptions> | undefined {
  const hasErrors = Object.keys(cfg.errorMap).length > 0
  if (
    !hasErrors &&
    cfg.onError === undefined &&
    cfg.onDefect === undefined &&
    !cfg.trace &&
    !cfg.scoped
  ) {
    return undefined
  }
  return {
    ...(hasErrors && { errors: { ...cfg.errorMap } }),
    ...(cfg.onError !== undefined && { onError: cfg.onError }),
    ...(cfg.onDefect !== undefined && { onDefect: cfg.onDefect }),
    ...(cfg.trace && { trace: true }),
    ...(cfg.scoped && { scoped: true }),
  }
}

function combineScopedOverrides(
  base: Partial<RunEffectOptions> | undefined,
  override: Partial<RunEffectOptions> | undefined,
): Partial<RunEffectOptions> | undefined {
  if (base === undefined) return override
  if (override === undefined) return base
  return mergeRunOpts(base as RunEffectOptions, override)
}

/** Wrap a route's handler so Effects execute against `holder` and `cfg` while honoring nested contexts. */
export function transformRouteForEffect<R>(
  r: Route,
  holder: EffectRuntimeHolder<R>,
  cfg: SharedEffectConfig,
): Route {
  if (r.kind === "static") return r

  const meta = getEffectRouteMeta(r.handler)
  const targetHandler = meta?.rawHandler ?? (r.handler as (ictx: InternalHandlerCtx) => unknown)
  const opts = makeRunOpts(cfg, r.path)
  const ownScopedOpts = snapshotScopedOverrides(cfg)
  const combinedScopedOpts = combineScopedOverrides(ownScopedOpts, meta?.scopedOpts)
  const routeOpts = meta?.scopedOpts !== undefined ? mergeRunOpts(opts, meta.scopedOpts) : opts
  const ownRouteHolder = meta?.ownHolder

  if (meta !== undefined) {
    const routeActiveEnv: ActiveEffectEnv = { holder, opts: routeOpts }
    const wrapped: RouteHandler = (
      ictx: InternalHandlerCtx,
    ): HandlerReturn | Promise<HandlerReturn> => {
      const parentEnv = getActiveEffectEnv(ictx)
      const activeFiberCtx = getActiveFiberContext(ictx)
      const isNested = parentEnv !== undefined && parentEnv.holder !== holder
      const effectiveOpts = isNested ? mergeRunOpts(parentEnv.opts, combinedScopedOpts) : routeOpts
      const effectiveHolder = isNested && !cfg.hasOwnRuntime ? parentEnv.holder : holder

      setActiveEffectEnv(
        ictx,
        isNested ? { holder: effectiveHolder, opts: effectiveOpts } : routeActiveEnv,
      )

      const out = targetHandler(ictx)
      if (Effect.isEffect(out)) {
        const eff = out as Effect.Effect<HandlerReturn, unknown, unknown>
        const innerOpts =
          activeFiberCtx !== undefined && combinedScopedOpts?.trace !== true
            ? { ...effectiveOpts, trace: false }
            : effectiveOpts

        if (isNested && cfg.hasOwnRuntime) {
          return runEffectWithMergedHolder(
            eff,
            holder,
            activeFiberCtx,
            parentEnv.holder,
            ictx,
            innerOpts,
          )
        }
        if (ownRouteHolder !== undefined && ownRouteHolder !== effectiveHolder) {
          return runEffectWithMergedHolder(
            eff,
            ownRouteHolder,
            activeFiberCtx,
            effectiveHolder,
            ictx,
            innerOpts,
          )
        }
        if (activeFiberCtx !== undefined) {
          return runEffectWithContext(eff, activeFiberCtx, ictx, innerOpts)
        }
        return runEffectFast(eff, effectiveHolder, ictx, effectiveOpts)
      }
      return out as HandlerReturn | Promise<HandlerReturn>
    }

    setEffectRouteMeta(wrapped, {
      rawHandler: targetHandler,
      ...(combinedScopedOpts !== undefined && { scopedOpts: combinedScopedOpts }),
      ...(ownRouteHolder !== undefined
        ? { ownHolder: ownRouteHolder }
        : cfg.hasOwnRuntime
          ? { ownHolder: holder }
          : {}),
    })
    return { ...r, handler: wrapped }
  }

  const routeActiveEnv: ActiveEffectEnv = { holder, opts }
  const wrappedPlain: RouteHandler = (
    ictx: InternalHandlerCtx,
  ): HandlerReturn | Promise<HandlerReturn> => {
    const parentEnv = getActiveEffectEnv(ictx)
    const isNested = parentEnv !== undefined && parentEnv.holder !== holder
    const effectiveOpts = isNested ? mergeRunOpts(parentEnv.opts, ownScopedOpts) : opts
    const effectiveHolder = isNested && !cfg.hasOwnRuntime ? parentEnv.holder : holder

    setActiveEffectEnv(
      ictx,
      isNested ? { holder: effectiveHolder, opts: effectiveOpts } : routeActiveEnv,
    )

    const out = targetHandler(ictx)
    if (Effect.isEffect(out)) {
      const eff = out as Effect.Effect<HandlerReturn, unknown, unknown>
      const activeFiberCtx = getActiveFiberContext(ictx)
      if (isNested && cfg.hasOwnRuntime) {
        return runEffectWithMergedHolder(
          eff,
          holder,
          activeFiberCtx,
          parentEnv.holder,
          ictx,
          activeFiberCtx !== undefined && ownScopedOpts?.trace !== true
            ? { ...effectiveOpts, trace: false }
            : effectiveOpts,
        )
      }
      if (activeFiberCtx !== undefined) {
        return runEffectWithContext(eff, activeFiberCtx, ictx, {
          ...effectiveOpts,
          trace: ownScopedOpts?.trace === true,
        })
      }
      return runEffectFast(eff, effectiveHolder, ictx, effectiveOpts)
    }
    return out as HandlerReturn | Promise<HandlerReturn>
  }

  return { ...r, handler: wrappedPlain }
}

/** Build the underlying `@hyper/core` `HyperPlugin` bound to `holder` and `cfg`. */
export function buildCoreEffectPlugin<R>(
  holder: EffectRuntimeHolder<R>,
  cfg: SharedEffectConfig,
): HyperPlugin {
  return {
    name: "@hyper/effect",
    transformRoute: (route: Route): Route => transformRouteForEffect(route, holder, cfg),
    ...(cfg.eager
      ? {
          build: async (): Promise<void> => {
            await holder.getContext()
          },
        }
      : {}),
    dispose: async (): Promise<void> => {
      await holder.dispose()
    },
  }
}

/**
 * Wrap a core plugin for direct `app({ plugins: [effectPlugin(...)] })` usage so
 * `testApp(builtApp)` gets an isolated cloned holder whose `dispose()` never tears
 * down the parent app's live `ManagedRuntime`.
 */
function buildIsolatedDirectPlugin<R>(
  rootHolder: EffectRuntimeHolder<R>,
  cfg: SharedEffectConfig,
): HyperPlugin {
  let seenRoutes = new WeakSet<Route>()
  let activeHolder: EffectRuntimeHolder<R> = rootHolder
  let activeCfg: SharedEffectConfig = cfg
  const cloneHolders: EffectRuntimeHolder<R>[] = []

  return {
    name: "@hyper/effect",
    transformRoute: (route: Route): Route => {
      if (seenRoutes.has(route)) {
        seenRoutes = new WeakSet<Route>()
        activeHolder = rootHolder.clone()
        activeCfg = cloneEffectConfig(cfg)
        cloneHolders.push(activeHolder)
      }
      seenRoutes.add(route)
      return transformRouteForEffect(route, activeHolder, activeCfg)
    },
    ...(cfg.eager
      ? {
          build: async (): Promise<void> => {
            await activeHolder.getContext()
          },
        }
      : {}),
    dispose: async (): Promise<void> => {
      const cloned = cloneHolders.pop()
      if (cloned !== undefined) {
        await cloned.dispose()
        return
      }
      await rootHolder.dispose()
    },
  }
}

/** Create the opt-in `@hyper/effect` plugin. */
export function effectPlugin<R = never, E = never, Scoped extends boolean = false>(
  options: EffectPluginOptions<R, E, Scoped> = {},
): EffectPlugin<Scoped extends true ? R | Scope.Scope : R> {
  type ROut = Scoped extends true ? R | Scope.Scope : R
  const holder = new EffectRuntimeHolder<ROut>({
    ...(options.runtime !== undefined && {
      runtime: options.runtime as ManagedRuntime.ManagedRuntime<ROut, unknown>,
    }),
    ...(options.layer !== undefined && {
      layer: options.layer as Layer.Layer<ROut, unknown, never>,
    }),
  })

  const cfg: SharedEffectConfig = {
    errorMap: options.errors ? { ...options.errors } : {},
    onError: options.onError,
    onDefect: options.onDefect,
    hasOwnRuntime: options.layer !== undefined || options.runtime !== undefined,
    provideRequestContext: options.provideRequestContext !== false,
    interruptOnAbort: options.interruptOnAbort !== false,
    trace: options.trace === true,
    scoped: options.scoped === true,
    eager: options.eager === true,
  }

  const corePlugin = buildCoreEffectPlugin(holder, cfg)
  const directPlugin = buildIsolatedDirectPlugin(holder, cfg)

  const extend = <C extends AppContext>(
    instance: Hyper<C, RouteMap, string>,
  ): EffectHyper<C, ROut, never, never> => {
    instance.plugin(corePlugin)
    return new EffectHyper<C, ROut, never, never>(instance, holder, cfg)
  }

  Object.defineProperty(extend, "name", { value: directPlugin.name, configurable: true })
  Object.assign(extend, {
    transformRoute: directPlugin.transformRoute,
    ...(directPlugin.build !== undefined && { build: directPlugin.build }),
    dispose: directPlugin.dispose,
    [HYPER_PLUGIN_EXTEND]: true as const,
  })
  return extend as unknown as EffectPlugin<ROut>
}

/** Primary Effect v4 + Hyper factory for root apps and modular sub-apps. */
export function hyperEffect<R = never, E = never, Scoped extends boolean = false>(
  options: HyperEffectOptions<R, E, Scoped> = {},
): EffectHyper<AppContext, Scoped extends true ? R | Scope.Scope : R, never, never> {
  const {
    layer,
    runtime,
    errors,
    onError,
    onDefect,
    provideRequestContext,
    interruptOnAbort,
    trace,
    scoped,
    eager,
    ...hyperOpts
  } = options

  return new Hyper(hyperOpts).use(
    effectPlugin<R, E, Scoped>({
      ...(layer !== undefined && { layer }),
      ...(runtime !== undefined && { runtime }),
      ...(errors !== undefined && { errors }),
      ...(onError !== undefined && { onError }),
      ...(onDefect !== undefined && { onDefect }),
      ...(provideRequestContext !== undefined && { provideRequestContext }),
      ...(interruptOnAbort !== undefined && { interruptOnAbort }),
      ...(trace !== undefined && { trace }),
      ...(scoped !== undefined && { scoped }),
      ...(eager !== undefined && { eager }),
    }),
  )
}
