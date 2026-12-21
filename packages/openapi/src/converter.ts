/**
 * SchemaConverter — the pluggable boundary.
 *
 * A converter inspects a Standard Schema value and returns an OpenAPI
 * JSON Schema fragment. The base @hyper/openapi package ships a
 * `fallbackConverter` that just emits `type: object`. Integrations like
 * `@hyper/openapi-zod` / `-valibot` / `-arktype` extend this.
 */

import type { StandardSchemaV1 } from "@hyper/core"

export type JsonSchema = Record<string, unknown>

export interface SchemaConverter {
  readonly name: string
  readonly canHandle: (s: unknown) => boolean
  readonly toJsonSchema: (s: unknown) => JsonSchema
}

interface StandardJsonSchemaLike {
  readonly "~standard": {
    readonly version: 1
    readonly jsonSchema: {
      readonly input: (opts: { readonly target: string }) => JsonSchema
      readonly output?: (opts: { readonly target: string }) => JsonSchema
    }
  }
}

function isStandardJsonSchema(s: unknown): s is StandardJsonSchemaLike {
  if (!s || (typeof s !== "object" && typeof s !== "function")) return false
  const std = (s as { "~standard"?: Record<string, unknown> })["~standard"]
  if (!std || typeof std !== "object") return false
  const js = std.jsonSchema as Record<string, unknown> | undefined
  return Boolean(js && typeof js === "object" && typeof js.input === "function")
}

/** Strip top-level `$schema` so fragments embed cleanly inside OpenAPI 3.1 / 3.2 documents. */
export function stripJsonSchemaDialect(schema: JsonSchema): JsonSchema {
  if (!("$schema" in schema)) return schema
  const { $schema: _ignored, ...rest } = schema
  return rest
}

/**
 * Built-in converter for the Standard JSON Schema v1 specification
 * (`~standard.jsonSchema`), natively supported by Zod v4+, Effect v4
 * (`effectSchema`), ArkType v2.1+, and other modern schema libraries.
 */
export const standardJsonSchemaConverter: SchemaConverter = {
  name: "standard-json-schema",
  canHandle: isStandardJsonSchema,
  toJsonSchema: (s) => {
    const std = (s as StandardJsonSchemaLike)["~standard"].jsonSchema
    try {
      return stripJsonSchemaDialect(std.input({ target: "draft-2020-12" }))
    } catch {
      try {
        return stripJsonSchemaDialect(std.input({ target: "openapi-3.0" }))
      } catch {
        return { type: "object" }
      }
    }
  },
}

export const fallbackConverter: SchemaConverter = {
  name: "fallback",
  canHandle: () => true,
  toJsonSchema: () => ({ type: "object" }),
}

export function firstConverter(
  converters: readonly SchemaConverter[],
  schema: unknown,
): SchemaConverter {
  for (const c of converters) if (c.canHandle(schema)) return c
  if (standardJsonSchemaConverter.canHandle(schema)) return standardJsonSchemaConverter
  return fallbackConverter
}

/**
 * Detect a Standard Schema value — gives us a baseline fall-through.
 */
export function isStandardSchema(x: unknown): x is StandardSchemaV1 {
  return Boolean(x && typeof x === "object" && "~standard" in (x as Record<string, unknown>))
}
