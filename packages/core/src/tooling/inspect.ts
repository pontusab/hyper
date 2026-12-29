/**
 * Booted-app performance introspection (`@hyper/core/inspect`).
 *
 * Classifies every route into its exact `Bun.serve({ routes })` compilation tier
 * using `@hyper/core`'s own compiler predicates (`bun-routes.ts`, `classifyHandler`,
 * `isBunNativePath`, `shadowedPaths`, `compileHooks`, `prepareRoute`) and re-exports
 * canonical app-level optimization rules shared by `@usehyper/cli` and `@hyper/dev-mcp`.
 *
 * Exposed on a dedicated subpath (`@hyper/core/inspect`) so importing `@hyper/core`
 * incurs 0 B of runtime bundle overhead.
 */

import {
  isDirectPureEligible,
  isFastPathEligible,
  isJsonPostPureEligible,
  isJsonPostRoute,
  isNativeStaticEligible,
} from "../runtime/bun-routes.ts"
import { type PreparedRoute, createRuntimeConfig, prepareRoute } from "../runtime/dispatch.ts"
import {
  HANDLER_BODY,
  HANDLER_FULL,
  HANDLER_PARAMS,
  HANDLER_QUERY,
  HANDLER_ZERO_ARG,
  type HandlerShapeMask,
  classifyHandler,
} from "../runtime/handler-shape.ts"
import { type HyperPlugin, compileHooks } from "../runtime/plugins.ts"
import { isBunNativePath, shadowedPaths } from "../runtime/router.ts"
import { DEFAULT_SECURITY, type SecurityDefaults } from "../security/defaults.ts"
import { type AppLike, type HttpMethod, type Route, resolveApp } from "../types.ts"
import { analyzeHandlerSignals } from "./inspect-signals.ts"

export {
  INTENTIONAL_APP_PLUGINS,
  INTENTIONAL_PRE_ROUTE_PLUGINS,
  PERF_SECURITY_GUARDRAILS,
  analyzeAppFindings,
} from "./inspect-rules.ts"

/** Exact execution tier compiled by `buildBunRoutes()` (fastest -> slowest). */
export type RoutePerfTier =
  | "native-static"
  | "native-direct-pure"
  | "native-json-post-pure"
  | "native-direct-ctx"
  | "native-json-post"
  | "native-lifecycle"
  | "fetch-fallback"

export type HandlerShapeName =
  | "zero-arg"
  | "pure-params"
  | "pure-query"
  | "pure-params-query"
  | "pure-body"
  | "pure-params-body"
  | "pure-mixed"
  | "full-ctx"

export type PluginHookKind =
  | "preRoute"
  | "derive"
  | "before"
  | "after"
  | "onError"
  | "onResponse"
  | "onNotFound"
  | "transformRoute"
  | "context"

export interface PluginHookSummary {
  readonly name: string
  readonly hooks: readonly PluginHookKind[]
}

export interface AppPerfFlags {
  readonly preRoutePlugins: readonly string[]
  readonly derivePlugins: readonly string[]
  readonly lifecyclePlugins: readonly string[]
  readonly onResponsePlugins: readonly string[]
  readonly onNotFoundPlugins: readonly string[]
  readonly hasFormatError: boolean
  readonly hasValidateResponses: boolean
  readonly useHeaders: boolean
  readonly rejectMethodOverride: boolean
  readonly emitHsts: boolean
  readonly checkUrl: boolean
  readonly fastEligible: boolean
  readonly nativeStaticEligible: boolean
  readonly plugins: readonly PluginHookSummary[]
  /** Maps each shadowed `:param` path to the wildcard or mixed-segment path shadowing it. */
  readonly shadowedBy: Readonly<Record<string, string>>
  /** Number of mounted Bun `HTMLBundle` `.page()` entries. */
  readonly pageCount: number
  /** Mounted `.page()` paths in registration order. */
  readonly pagePaths: readonly string[]
}

export interface RouteHandlerSignals {
  readonly isAsync: boolean
  readonly hasAwait: boolean
  readonly canBecomePureShape: boolean
  readonly pureReason?:
    "nested-destructure" | "identifier-param" | "function-expr" | "default-or-rest"
  readonly suggestedPureParams?: string
  readonly hasUnusedQuery: boolean
  readonly returnsConstantLiteral: boolean
  readonly constantLiteralKind?: "string" | "json"
}

export interface RoutePerfProfile {
  readonly method: HttpMethod
  readonly path: string
  readonly tier: RoutePerfTier
  readonly nativeRoute: boolean
  readonly kind: "fn" | "static"
  readonly handlerShape: HandlerShapeName
  readonly signals: RouteHandlerSignals
  readonly hasInput: boolean
  readonly inputSchemas: {
    readonly params: boolean
    readonly query: boolean
    readonly body: boolean
    readonly headers: boolean
  }
  readonly hasRouteHeaders: boolean
  readonly timeoutMs: number
  readonly middlewareTags: readonly string[]
  readonly blockers: readonly string[]
}

export interface AppPerfSummary {
  readonly total: number
  readonly nativeCount: number
  readonly nativePct: number
  readonly fastPathCount: number
  readonly fastPathPct: number
  readonly byTier: Readonly<Record<RoutePerfTier, number>>
}

export interface AppPerfProfile {
  readonly appFlags: AppPerfFlags
  readonly routes: readonly RoutePerfProfile[]
  readonly summary: AppPerfSummary
}

export interface InspectPerformanceOptions {
  /** Plugin names to exclude when computing tiers (e.g. `["@hyper/dev-mcp"]` for prod simulation). */
  readonly ignorePlugins?: readonly string[]
  /** Exclude routes marked `meta.internal: true`. Default: `false`. */
  readonly excludeInternal?: boolean
  /** Override `NODE_ENV` used for HSTS `emitHsts` evaluation. Default: `process.env.NODE_ENV`. */
  readonly nodeEnv?: string
}

export type PerfImpact = "high" | "medium" | "low"
export type PerfSafety = "safe" | "tradeoff" | "architecture"

export interface AppPerfFinding {
  readonly id: string
  readonly impact: PerfImpact
  readonly safety: PerfSafety
  readonly scope: "app" | "route"
  readonly title: string
  readonly route?: string
  readonly routes?: readonly string[]
  readonly currentTier?: RoutePerfTier
  readonly targetTier?: RoutePerfTier
  readonly estimatedGain: string
  readonly why: string
  readonly fix: string
  readonly before?: string
  readonly after?: string
  readonly verify: string
  readonly docsUrl?: string
  readonly securityNote?: string
}

const FAST_PATH_TIERS = new Set<RoutePerfTier>([
  "native-static",
  "native-direct-pure",
  "native-json-post-pure",
  "native-direct-ctx",
  "native-json-post",
])

function shapeToName(mask: HandlerShapeMask): HandlerShapeName {
  if (mask === HANDLER_FULL) return "full-ctx"
  if (mask === HANDLER_ZERO_ARG) return "zero-arg"
  if (mask === HANDLER_PARAMS) return "pure-params"
  if (mask === HANDLER_QUERY) return "pure-query"
  if (mask === (HANDLER_PARAMS | HANDLER_QUERY)) return "pure-params-query"
  if (mask === HANDLER_BODY) return "pure-body"
  if (mask === (HANDLER_PARAMS | HANDLER_BODY)) return "pure-params-body"
  return "pure-mixed"
}

function summarizePlugins(plugins: readonly HyperPlugin[]): readonly PluginHookSummary[] {
  const out: PluginHookSummary[] = []
  for (const p of plugins) {
    const hooks: PluginHookKind[] = []
    if (p.request?.preRoute) hooks.push("preRoute")
    if (p.derive) hooks.push("derive")
    if (p.request?.before) hooks.push("before")
    if (p.request?.after) hooks.push("after")
    if (p.request?.onError) hooks.push("onError")
    if (p.request?.onResponse) hooks.push("onResponse")
    if (p.request?.onNotFound) hooks.push("onNotFound")
    if (p.transformRoute) hooks.push("transformRoute")
    if (p.context) hooks.push("context")
    out.push({ name: p.name, hooks })
  }
  return out
}

function findShadowingSources(
  allPaths: Iterable<string>,
  shadowed: ReadonlySet<string>,
): Readonly<Record<string, string>> {
  if (shadowed.size === 0) return {}
  const nonNative: string[] = []
  for (const p of allPaths) {
    if (!isBunNativePath(p)) nonNative.push(p)
  }
  const map: Record<string, string> = {}
  for (const target of shadowed) {
    let culprit = nonNative[0] ?? "(non-native route)"
    for (const candidate of nonNative) {
      if (shadowedPaths([candidate, target]).has(target)) {
        culprit = candidate
        break
      }
    }
    map[target] = culprit
  }
  return map
}

/**
 * Introspect a built `HyperApp` or `Hyper` builder and classify every route into its
 * exact `Bun.serve({ routes })` compilation tier.
 */
export function inspectPerformance(
  target: AppLike,
  opts: InspectPerformanceOptions = {},
): AppPerfProfile {
  const app = resolveApp(target)
  const cfg = app.config
  const security: SecurityDefaults =
    cfg.security === undefined
      ? DEFAULT_SECURITY
      : { ...DEFAULT_SECURITY, ...cfg.security, serverHeader: false }

  const ignored = new Set(opts.ignorePlugins ?? [])
  const allPlugins = cfg.plugins ?? []
  const plugins = ignored.size > 0 ? allPlugins.filter((p) => !ignored.has(p.name)) : allPlugins

  const hooks = compileHooks(plugins)
  const rt = createRuntimeConfig(security, hooks, cfg.formatError, opts.nodeEnv)

  const pluginSummaries = summarizePlugins(plugins)
  const pluginsWith = (...kinds: readonly PluginHookKind[]): readonly string[] =>
    pluginSummaries.filter((p) => kinds.some((k) => p.hooks.includes(k))).map((p) => p.name)

  const preRoutePlugins = pluginsWith("preRoute")
  const derivePlugins = pluginsWith("derive")
  const lifecyclePlugins = pluginsWith("before", "after", "onError")
  const onResponsePlugins = pluginsWith("onResponse")
  const onNotFoundPlugins = pluginsWith("onNotFound")

  const hasValidateResponses = plugins.some((p) => p.name === "@hyper/core:validate-responses")
  const fastEligible = isFastPathEligible(rt)
  const nativeStaticEligible = isNativeStaticEligible(rt)

  const rawRoutes = opts.excludeInternal
    ? app.routeList.filter((r) => !r.meta.internal)
    : app.routeList

  const allPaths = app.routeList.map((r) => r.path)
  const shadowed = shadowedPaths(allPaths)
  const shadowedBy = findShadowingSources(allPaths, shadowed)

  const byTier: Record<RoutePerfTier, number> = {
    "native-static": 0,
    "native-direct-pure": 0,
    "native-json-post-pure": 0,
    "native-direct-ctx": 0,
    "native-json-post": 0,
    "native-lifecycle": 0,
    "fetch-fallback": 0,
  }

  const routes: RoutePerfProfile[] = rawRoutes.map((route: Route) => {
    const cr: PreparedRoute = prepareRoute(route, security)
    const shape = classifyHandler(route.handler)
    const middlewareTags = route.middlewareTags ?? []
    const jsonPost = isJsonPostRoute(cr)
    const signals = analyzeHandlerSignals(route.handler, shape, middlewareTags.length > 0, jsonPost)

    const blockers: string[] = []
    let tier: RoutePerfTier
    let nativeRoute = true

    if (rt.hooks.preRoute.length > 0) {
      nativeRoute = false
      tier = "fetch-fallback"
      blockers.push(
        `preRoute plugin(s) disable Bun.serve native routes: ${preRoutePlugins.join(", ")}`,
      )
    } else if (!isBunNativePath(route.path)) {
      nativeRoute = false
      tier = "fetch-fallback"
      blockers.push(
        route.path.includes("*")
          ? "wildcard (*) path is routed via JS Trie fetch()"
          : "mixed intra-segment param pattern is routed via JS Trie fetch()",
      )
    } else if (shadowed.has(route.path)) {
      nativeRoute = false
      tier = "fetch-fallback"
      blockers.push(`shadowed out of Bun.serve native routes by ${shadowedBy[route.path]}`)
    } else if (
      nativeStaticEligible &&
      route.kind === "static" &&
      route.staticResponse !== undefined
    ) {
      tier = "native-static"
    } else if (fastEligible && !cr.hasInput) {
      if (isDirectPureEligible(rt, cr, shape)) {
        tier = "native-direct-pure"
      } else {
        tier = "native-direct-ctx"
        if (rt.checkUrl) blockers.push("security URL check (rejectMethodOverride / HSTS) active")
        if (cr.headers !== null) blockers.push("route meta.headers overrides set")
        if (shape === HANDLER_FULL && middlewareTags.length === 0) {
          blockers.push("handler signature requires RequestContext allocation")
        }
      }
    } else if (fastEligible && jsonPost) {
      if (isJsonPostPureEligible(rt, cr, shape)) {
        tier = "native-json-post-pure"
      } else {
        tier = "native-json-post"
        if (rt.checkUrl) blockers.push("security URL check (rejectMethodOverride / HSTS) active")
        if (cr.timeoutMs > 0) blockers.push(`per-request timeout (${cr.timeoutMs}ms) wraps Promise`)
        if (cr.headers !== null) blockers.push("route meta.headers overrides set")
        if (
          shape !== HANDLER_BODY &&
          shape !== (HANDLER_PARAMS | HANDLER_BODY) &&
          middlewareTags.length === 0
        ) {
          blockers.push("handler signature requires RequestContext allocation")
        }
      }
    } else {
      tier = "native-lifecycle"
      if (rt.formatError !== undefined) blockers.push("custom formatError enabled")
      if (lifecyclePlugins.length > 0) {
        blockers.push(`lifecycle hook plugin(s): ${lifecyclePlugins.join(", ")}`)
      }
      if (derivePlugins.length > 0) {
        blockers.push(`app-wide derive(): ${derivePlugins.join(", ")}`)
      }
      if (fastEligible && cr.hasInput && !jsonPost) {
        const active = [
          route.params && "params",
          route.query && "query",
          route.body && "body",
          route.headers && "headers",
          cr.rawBody && "rawBody",
        ].filter(Boolean)
        blockers.push(`validated inputs (${active.join(", ")}) use sync-first lifecycle dispatch`)
      }
    }

    byTier[tier]++

    return {
      method: route.method,
      path: route.path,
      tier,
      nativeRoute,
      kind: route.kind,
      handlerShape: shapeToName(shape),
      signals,
      hasInput: cr.hasInput,
      inputSchemas: {
        params: Boolean(route.params),
        query: Boolean(route.query),
        body: Boolean(route.body),
        headers: Boolean(route.headers),
      },
      hasRouteHeaders: cr.headers !== null,
      timeoutMs: cr.timeoutMs,
      middlewareTags,
      blockers,
    }
  })

  const total = routes.length
  const nativeCount = routes.filter((r) => r.nativeRoute).length
  const fastPathCount = routes.filter((r) => FAST_PATH_TIERS.has(r.tier)).length

  return {
    appFlags: {
      preRoutePlugins,
      derivePlugins,
      lifecyclePlugins,
      onResponsePlugins,
      onNotFoundPlugins,
      hasFormatError: rt.formatError !== undefined,
      hasValidateResponses,
      useHeaders: rt.useHeaders,
      rejectMethodOverride: rt.rejectMethodOverride,
      emitHsts: rt.emitHsts,
      checkUrl: rt.checkUrl,
      fastEligible,
      nativeStaticEligible,
      plugins: pluginSummaries,
      shadowedBy,
      pageCount: app.pageList.length,
      pagePaths: app.pageList.map((p) => p.path),
    },
    routes,
    summary: {
      total,
      nativeCount,
      nativePct: total === 0 ? 100 : Math.round((nativeCount / total) * 100),
      fastPathCount,
      fastPathPct: total === 0 ? 100 : Math.round((fastPathCount / total) * 100),
      byTier,
    },
  }
}
