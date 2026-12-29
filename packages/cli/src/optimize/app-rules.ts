/**
 * Booted-app introspection rules and `package-perf.json` overhead enrichment
 * for `hyper optimize`.
 *
 * Delegates route tier classification and canonical app rules to `@hyper/core/inspect`
 * (single source of truth) and enriches active plugins/routes with measured
 * `+µs/req` overhead from the bundled `package-perf.json` snapshot.
 */

import type { HyperApp } from "@hyper/core"
import type { AppPerfFinding, AppPerfProfile, RoutePerfTier } from "@hyper/core/inspect"
import { loadComponentModule } from "../load-app.ts"
import { SNAPSHOT_INDEX } from "../registry/snapshot.ts"
import type { PackagePerf } from "../registry/types.ts"
import {
  type EnrichedRouteProfile,
  type PerfFinding,
  type RuntimePluginOverhead,
  SECURITY_GUARDRAILS,
  fromAppFinding,
} from "./types.ts"

interface CoreInspectModule {
  readonly inspectPerformance: (
    app: HyperApp,
    opts?: { readonly ignorePlugins?: readonly string[]; readonly excludeInternal?: boolean },
  ) => AppPerfProfile
  readonly analyzeAppFindings: (profile: AppPerfProfile) => readonly AppPerfFinding[]
  readonly INTENTIONAL_APP_PLUGINS?: ReadonlySet<string>
  readonly PERF_SECURITY_GUARDRAILS?: readonly string[]
}

const REQUEST_HOOKS = new Set([
  "preRoute",
  "derive",
  "before",
  "after",
  "onError",
  "onResponse",
  "onNotFound",
])

let perfLookupCache: ReadonlyMap<string, PackagePerf> | null = null

function getPerfLookup(): ReadonlyMap<string, PackagePerf> {
  if (perfLookupCache === null) {
    const map = new Map<string, PackagePerf>()
    for (const c of SNAPSHOT_INDEX.components) {
      if (c.perf) map.set(c.name, c.perf)
    }
    perfLookupCache = map
  }
  return perfLookupCache
}

/** Map a Hyper plugin name or middleware tag (e.g. `@hyper/rate-limit:auth`) to its registry slug. */
export function tagToPackageSlug(tag: string): string | null {
  if (!tag.startsWith("@hyper/")) return null
  const rest = tag.slice("@hyper/".length)
  const colon = rest.indexOf(":")
  return colon === -1 ? rest : rest.slice(0, colon)
}

export function lookupPackageOverheadUs(tag: string): {
  readonly overheadUs: number | null
  readonly scope: string
} {
  const slug = tagToPackageSlug(tag)
  if (!slug) return { overheadUs: null, scope: "custom" }
  const perf = getPerfLookup().get(slug)
  if (!perf) return { overheadUs: null, scope: "custom" }
  return { overheadUs: perf.runtime.overheadUs, scope: perf.scope }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function emptyProfile(): AppPerfProfile {
  const byTier: Record<RoutePerfTier, number> = {
    "native-static": 0,
    "native-direct-pure": 0,
    "native-json-post-pure": 0,
    "native-direct-ctx": 0,
    "native-json-post": 0,
    "native-lifecycle": 0,
    "fetch-fallback": 0,
  }
  return {
    appFlags: {
      preRoutePlugins: [],
      derivePlugins: [],
      lifecyclePlugins: [],
      onResponsePlugins: [],
      onNotFoundPlugins: [],
      hasFormatError: false,
      hasValidateResponses: false,
      useHeaders: true,
      rejectMethodOverride: false,
      emitHsts: false,
      checkUrl: false,
      fastEligible: false,
      nativeStaticEligible: false,
      plugins: [],
      shadowedBy: {},
      pageCount: 0,
      pagePaths: [],
    },
    routes: [],
    summary: {
      total: 0,
      nativeCount: 0,
      nativePct: 100,
      fastPathCount: 0,
      fastPathPct: 100,
      byTier,
    },
  }
}

export interface AppAnalysisResult {
  readonly profile: AppPerfProfile
  readonly runtimeProfile: readonly RuntimePluginOverhead[]
  readonly routes: readonly EnrichedRouteProfile[]
  readonly findings: readonly PerfFinding[]
  readonly estimatedAppOverheadUs: number
  readonly guardrails: readonly string[]
}

export async function analyzeBootedApp(app: HyperApp): Promise<AppAnalysisResult> {
  const inspectMod =
    (await loadComponentModule<CoreInspectModule>("core", "tooling/inspect")) ??
    (await loadComponentModule<CoreInspectModule>("core", "inspect"))

  if (!inspectMod) {
    return {
      profile: emptyProfile(),
      runtimeProfile: [],
      routes: [],
      findings: [
        {
          id: "perf-core-upgrade-needed",
          impact: "low",
          safety: "safe",
          scope: "app",
          title: "Local `@hyper/core` copy predates `@hyper/core/inspect`",
          estimatedGain: "Unlocks exact Bun.serve route tier classification and plugin profiling",
          why: "Your installed copy of `@hyper/core` does not include `tooling/inspect.ts`; source-level rules still ran, but live route tier introspection was skipped.",
          fix: "Update your local `@hyper/core` component via `hyper update core`.",
          verify: "hyper optimize --json",
        },
      ],
      estimatedAppOverheadUs: 0,
      guardrails: SECURITY_GUARDRAILS,
    }
  }

  const profile = inspectMod.inspectPerformance(app)
  const findings: PerfFinding[] = inspectMod.analyzeAppFindings(profile).map(fromAppFinding)
  const intentionalPlugins = inspectMod.INTENTIONAL_APP_PLUGINS
  const guardrails = inspectMod.PERF_SECURITY_GUARDRAILS ?? SECURITY_GUARDRAILS

  // Build transparent Runtime Profile for active request-path plugins using package-perf.json
  const runtimeProfile: RuntimePluginOverhead[] = []
  let appOverheadUs = 0
  const seenPlugins = new Set<string>()
  for (const p of profile.appFlags.plugins) {
    const reqHooks = p.hooks.filter((h) => REQUEST_HOOKS.has(h))
    if (reqHooks.length === 0) continue
    const key = `${p.name}:${reqHooks.join(",")}`
    if (seenPlugins.has(key)) continue
    seenPlugins.add(key)

    const { overheadUs, scope } = lookupPackageOverheadUs(p.name)
    if (overheadUs !== null && overheadUs > 0) appOverheadUs += overheadUs
    runtimeProfile.push({
      name: p.name,
      hooks: reqHooks,
      overheadUs,
      scope,
      intentional: intentionalPlugins?.has(p.name) ?? false,
    })
  }
  appOverheadUs = round2(appOverheadUs)

  // Enrich each route with estimated total framework overhead (app plugins + route middleware)
  const routes: EnrichedRouteProfile[] = profile.routes.map((r) => {
    let mwOverhead = 0
    for (const tag of r.middlewareTags) {
      const { overheadUs } = lookupPackageOverheadUs(tag)
      if (overheadUs !== null && overheadUs > 0) mwOverhead += overheadUs
    }
    const totalUs = round2(appOverheadUs + mwOverhead)

    if (mwOverhead >= 3.0 && r.middlewareTags.length >= 3) {
      const label = `${r.method} ${r.path}`
      findings.push({
        id: "perf-middleware-budget",
        impact: "low",
        safety: "architecture",
        scope: "route",
        title: `\`${label}\` stacks ${r.middlewareTags.length} middleware (+${round2(mwOverhead)} µs/req estimated)`,
        route: label,
        currentTier: r.tier,
        estimatedGain: `Up to ~${round2(mwOverhead)} µs/req if non-essential middleware is scoped to specific routes`,
        why: `Each middleware adds closure + header/store work (${r.middlewareTags.join(" -> ")}).`,
        fix: "Audit whether every middleware in this stack is required on this route (e.g. skip `compress`/`etag` on tiny JSON or `session` on stateless API routes).",
        verify: `hyper bench --path ${r.path.replace(/:[A-Za-z_]\w*/g, "1")} --method ${r.method} --json`,
      })
    }

    return {
      ...r,
      estimatedOverheadUs: totalUs,
      hintCount: 0,
    }
  })

  return {
    profile,
    runtimeProfile,
    routes,
    findings,
    estimatedAppOverheadUs: appOverheadUs,
    guardrails,
  }
}
