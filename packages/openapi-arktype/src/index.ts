/**
 * @hyper/openapi-arktype — SchemaConverter for ArkType (v2 / v2.1+).
 *
 * Prefers Standard JSON Schema v1 (`~standard.jsonSchema`) when present, and
 * falls back to ArkType's `.toJsonSchema()` method so users get full JSON Schema
 * Draft 2020-12 without pulling ArkType into `@hyper/openapi`.
 */

import {
  type JsonSchema,
  type SchemaConverter,
  standardJsonSchemaConverter,
  stripJsonSchemaDialect,
} from "@hyper/openapi"

interface ArkType {
  readonly toJsonSchema?: () => JsonSchema
  readonly infer?: unknown
  readonly definition?: unknown
}

function isArkType(s: unknown): s is ArkType {
  if (!s || (typeof s !== "object" && typeof s !== "function")) return false
  const x = s as Record<string, unknown>
  return typeof x.toJsonSchema === "function" && ("infer" in x || "definition" in x)
}

export const arktypeConverter: SchemaConverter = {
  name: "arktype",
  canHandle: isArkType,
  toJsonSchema: (s, side) => {
    if (standardJsonSchemaConverter.canHandle(s)) {
      return standardJsonSchemaConverter.toJsonSchema(s, side)
    }
    const t = s as ArkType
    try {
      return stripJsonSchemaDialect(t.toJsonSchema?.() ?? { type: "object" })
    } catch {
      return { type: "object" }
    }
  },
}
