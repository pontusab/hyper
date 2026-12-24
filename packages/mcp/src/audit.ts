/**
 * Audit — list the MCP-exposed surface and whether each tool requires auth.
 */

import { type HyperApp, type Route, toMCPManifest } from "@hyper/core"

export interface AuditReport {
  readonly exposedCount: number
  readonly total: number
  readonly tools: readonly {
    readonly name: string
    readonly description: string
    readonly method: string
    readonly path: string
    readonly requiresAuth: boolean
  }[]
  /** Tools that can change data and have no auth the audit recognises. */
  readonly unauthenticatedMutations: readonly string[]
}

const AUTH_MIDDLEWARE = new Set([
  "@hyper/auth",
  "@hyper/auth-jwt",
  "@hyper/api-key",
  "@hyper/basic-auth",
])
const READ_ONLY = new Set(["GET", "HEAD", "OPTIONS"])

/** Custom auth middleware can't be recognised, so its routes declare `meta: { auth: true }`. */
function requiresAuth(route: Route): boolean {
  return (
    (route.meta as { auth?: unknown }).auth === true ||
    (route.middlewareTags ?? []).some((tag) => AUTH_MIDDLEWARE.has(tag))
  )
}

export function auditMcp(app: HyperApp): AuditReport {
  const manifest = toMCPManifest(app)
  const byPath = new Map(app.routeList.map((r) => [`${r.method} ${r.path}`, r]))
  const tools = manifest.tools.map((t) => {
    const route = byPath.get(`${t.method} ${t.path}`)
    return {
      name: t.name,
      description: t.description,
      method: t.method,
      path: t.path,
      requiresAuth: route !== undefined && requiresAuth(route),
    }
  })
  return {
    exposedCount: tools.length,
    total: app.routeList.filter((r) => !r.meta.internal).length,
    tools,
    unauthenticatedMutations: tools
      .filter((t) => !t.requiresAuth && !READ_ONLY.has(t.method))
      .map((t) => t.name),
  }
}

export function formatAuditHuman(report: AuditReport): string {
  const lines: string[] = []
  lines.push(`MCP surface: ${report.exposedCount}/${report.total} routes exposed\n`)
  for (const t of report.tools) {
    const auth = t.requiresAuth ? " [auth]" : READ_ONLY.has(t.method) ? "" : " [no auth]"
    lines.push(`  ${t.method.padEnd(6)} ${t.path}${auth}`)
    lines.push(`    ${t.description}`)
  }
  if (report.unauthenticatedMutations.length > 0) {
    lines.push(
      `\nWarning: ${report.unauthenticatedMutations.length} tool(s) can change data without auth: ${report.unauthenticatedMutations.join(", ")}`,
      "Add auth middleware, or set `meta: { auth: true }` if yours isn't a Hyper component.",
    )
  }
  return lines.join("\n")
}
