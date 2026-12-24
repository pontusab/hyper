/**
 * `snapshotManifest(app)` — guards the public contract in a single
 * assertion. Snapshots OpenAPI + MCP + client manifests together with a
 * stable structure. A breaking change to any surface fails the snapshot.
 */

import {
  type HyperApp,
  type ManifestConfig,
  type Route,
  toClientManifest,
  toMCPManifest,
  toOpenAPI,
} from "@hyper/core"

export interface ManifestSnapshot {
  readonly openapi: unknown
  readonly mcp: unknown
  readonly client: unknown
  /** Inputs the manifests can't describe, as the validator's own structure. */
  readonly schemas?: Record<string, unknown>
}

/**
 * Pass `converters` for validators without JSON Schema support, such as Valibot, to get real
 * JSON Schema in the snapshot. Without one, their structure is recorded, so changes still show.
 */
export function snapshotManifest(app: HyperApp, config: ManifestConfig = {}): ManifestSnapshot {
  const schemas = undescribedSchemas(app.routeList, config)
  return {
    openapi: toOpenAPI(app, { title: "snapshot", version: "0.0.0", ...config }),
    mcp: toMCPManifest(app, config),
    client: toClientManifest(app, config),
    ...(Object.keys(schemas).length > 0 && { schemas }),
  }
}

function undescribedSchemas(
  routes: readonly Route[],
  { converters = [] }: ManifestConfig,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const r of routes) {
    if (r.meta.internal) continue
    const parts = { params: r.params, query: r.query, body: r.body, headers: r.headers }
    const responses = Object.entries(r.responses ?? {}).map(([s, v]) => [`response ${s}`, v])
    for (const [part, schema] of [...Object.entries(parts), ...responses] as [string, unknown][]) {
      if (schema === undefined || converters.some((c) => c.canHandle(schema))) continue
      const std = (schema as { "~standard"?: { jsonSchema?: unknown } })["~standard"]
      if (std?.jsonSchema !== undefined) continue
      const structure = structureOf(schema, [])
      if (structure !== undefined) out[`${r.method} ${r.path} ${part}`] = structure
    }
  }
  return out
}

/** The plain data in a schema. Functions and internals (`~standard`) say nothing about it. */
function structureOf(value: unknown, parents: readonly unknown[]): unknown {
  if (typeof value === "function" || typeof value === "symbol" || value === undefined) {
    return undefined
  }
  if (typeof value === "bigint" || value instanceof RegExp) return String(value)
  if (value === null || typeof value !== "object" || value instanceof Date) return value
  if (parents.includes(value)) return "[circular]"
  const inside = [...parents, value]
  if (Array.isArray(value)) return value.map((v) => structureOf(v, inside) ?? null)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (k.startsWith("~")) continue
    const structure = structureOf(v, inside)
    if (structure !== undefined) out[k] = structure
  }
  return Object.keys(out).length > 0 ? out : undefined
}
