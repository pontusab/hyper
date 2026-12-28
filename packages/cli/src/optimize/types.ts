/**
 * Versioned report types, sorting, filtering, and security guardrails for `hyper optimize`.
 */

import type {
  AppPerfFinding,
  AppPerfFlags,
  AppPerfSummary,
  PerfImpact,
  PerfSafety,
  RoutePerfProfile,
  RoutePerfTier,
} from "@hyper/core/inspect"
import type { BenchReport } from "../bench-runner.ts"

export type {
  AppPerfFlags,
  AppPerfSummary,
  PerfImpact,
  PerfSafety,
  RoutePerfProfile,
  RoutePerfTier,
}

export type PerfScope = "app" | "route" | "code" | "deps" | "build"
export type OptimizeFormat = "human" | "json" | "agent"

export interface SourceLocation {
  readonly file: string
  readonly line: number
}

export interface PerfFinding {
  readonly id: string
  readonly impact: PerfImpact
  readonly safety: PerfSafety
  readonly scope: PerfScope
  readonly title: string
  readonly route?: string
  readonly routes?: readonly string[]
  readonly location?: SourceLocation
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

export interface RuntimePluginOverhead {
  readonly name: string
  readonly hooks: readonly string[]
  readonly overheadUs: number | null
  readonly scope: string
  readonly intentional: boolean
}

export interface EnrichedRouteProfile extends RoutePerfProfile {
  readonly estimatedOverheadUs: number
  readonly hintCount: number
  readonly bench?: BenchReport
}

export interface PerfReportSummary extends AppPerfSummary {
  readonly findings: {
    readonly total: number
    readonly high: number
    readonly medium: number
    readonly low: number
    readonly safe: number
  }
  readonly estimatedAppOverheadUs: number
  readonly topAction?: {
    readonly id: string
    readonly impact: PerfImpact
    readonly safety: PerfSafety
    readonly title: string
    readonly target: string
  }
}

export interface PerfReport {
  readonly schemaVersion: 1
  readonly entry: string
  readonly durationMs: number
  readonly ok: boolean
  readonly summary: PerfReportSummary
  readonly appFlags: AppPerfFlags
  readonly runtimeProfile: readonly RuntimePluginOverhead[]
  readonly routes: readonly EnrichedRouteProfile[]
  readonly findings: readonly PerfFinding[]
  readonly benchSkippedRoutes?: readonly string[]
  readonly guardrails: readonly string[]
}

export const SECURITY_GUARDRAILS: readonly string[] = Object.freeze([
  "Never disable `security.rejectProtoKeys`, `security.bodyLimitBytes`, or `security.maxJsonDepth` to chase micro-benchmark speed.",
  "Never remove auth, CSRF (`csrfGuard()`), or rate-limiting (`authRateLimit()`) middleware from protected or mutating routes.",
  'Prefer `safety: "safe"` wins first; review `safety: "tradeoff"` notes (caching, response validation, proxy headers) before applying.',
])

const IMPACT_RANK: Readonly<Record<PerfImpact, number>> = {
  high: 0,
  medium: 1,
  low: 2,
}

const SAFETY_RANK: Readonly<Record<PerfSafety, number>> = {
  safe: 0,
  architecture: 1,
  tradeoff: 2,
}

export function impactRank(impact: PerfImpact): number {
  return IMPACT_RANK[impact]
}

export function sortFindings(findings: readonly PerfFinding[]): readonly PerfFinding[] {
  return [...findings].sort((a, b) => {
    const imp = IMPACT_RANK[a.impact] - IMPACT_RANK[b.impact]
    if (imp !== 0) return imp
    const saf = SAFETY_RANK[a.safety] - SAFETY_RANK[b.safety]
    if (saf !== 0) return saf
    const idCmp = a.id.localeCompare(b.id)
    if (idCmp !== 0) return idCmp
    const targetA = a.location ? `${a.location.file}:${a.location.line}` : (a.route ?? "")
    const targetB = b.location ? `${b.location.file}:${b.location.line}` : (b.route ?? "")
    return targetA.localeCompare(targetB)
  })
}

export function fromAppFinding(f: AppPerfFinding): PerfFinding {
  return {
    id: f.id,
    impact: f.impact,
    safety: f.safety,
    scope: f.scope,
    title: f.title,
    ...(f.route !== undefined && { route: f.route }),
    ...(f.routes !== undefined && { routes: f.routes }),
    ...(f.currentTier !== undefined && { currentTier: f.currentTier }),
    ...(f.targetTier !== undefined && { targetTier: f.targetTier }),
    estimatedGain: f.estimatedGain,
    why: f.why,
    fix: f.fix,
    ...(f.before !== undefined && { before: f.before }),
    ...(f.after !== undefined && { after: f.after }),
    verify: f.verify,
    ...(f.docsUrl !== undefined && { docsUrl: f.docsUrl }),
    ...(f.securityNote !== undefined && { securityNote: f.securityNote }),
  }
}

export function meetsMinImpact(impact: PerfImpact, min: PerfImpact): boolean {
  return IMPACT_RANK[impact] <= IMPACT_RANK[min]
}
