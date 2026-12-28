/**
 * SchemaConverter — the pluggable boundary.
 *
 * A converter inspects a Standard Schema value and returns an OpenAPI
 * JSON Schema fragment. The base @hyper/openapi package ships
 * `standardJsonSchemaConverter` (automatic for Zod v4+, Effect v4, ArkType v2.1+)
 * and `fallbackConverter` (`{ type: "object" }`). Integrations like
 * `@hyper/openapi-zod` / `-valibot` / `-arktype` extend this for older versions.
 */

import type { StandardSchemaV1 } from "@hyper/core"

export type JsonSchema = Record<string, unknown>

export interface SchemaConverter {
  readonly name: string
  readonly canHandle: (s: unknown) => boolean
  /** `side` is `"output"` for responses, where defaults are filled in. Default: `"input"`. */
  readonly toJsonSchema: (s: unknown, side?: "input" | "output") => JsonSchema
}

interface JsonSchemaOptions {
  readonly target: string
  readonly libraryOptions?: Record<string, unknown>
}

/** Zod refuses the whole schema when one field, such as a date or file, has no JSON Schema form. */
const LIBRARY_OPTIONS = {
  unrepresentable: "any",
  override({ zodSchema, jsonSchema }: { zodSchema?: ZodLike; jsonSchema?: JsonSchema }) {
    if (jsonSchema === undefined) return
    const type = zodSchema?._zod?.def?.type
    if (type === "date") {
      jsonSchema.type = "string"
      jsonSchema.format = "date-time"
    } else if (type === "file") {
      jsonSchema.type = "string"
      jsonSchema.format = "binary"
      jsonSchema.contentEncoding = "binary"
    }
  },
}

interface ZodLike {
  readonly _zod?: { readonly def?: { readonly type?: string } }
}

interface StandardJsonSchemaLike {
  readonly "~standard": {
    readonly version: 1
    readonly jsonSchema: {
      readonly input: (opts: JsonSchemaOptions) => JsonSchema
      readonly output?: (opts: JsonSchemaOptions) => JsonSchema
    }
  }
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function isStandardJsonSchema(s: unknown): s is StandardJsonSchemaLike {
  if (!s || (typeof s !== "object" && typeof s !== "function")) return false
  const std = (s as { "~standard"?: unknown })["~standard"]
  if (!isPlainRecord(std) || std.version !== 1) return false
  const js = std.jsonSchema
  return isPlainRecord(js) && typeof js.input === "function"
}

/** Strip top-level `$schema` so fragments embed cleanly inside OpenAPI 3.1 / 3.2 documents. */
export function stripJsonSchemaDialect(schema: JsonSchema): JsonSchema {
  if (!isPlainRecord(schema)) return { type: "object" }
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
  toJsonSchema: (s, side = "input") => {
    const std = (s as StandardJsonSchemaLike)["~standard"].jsonSchema
    for (const target of ["draft-2020-12", "openapi-3.0"] as const) {
      try {
        const out = (std[side] ?? std.input)({ target, libraryOptions: LIBRARY_OPTIONS })
        if (isPlainRecord(out)) return stripJsonSchemaDialect(out)
      } catch {
        // Try next supported JSON Schema target.
      }
    }
    return { type: "object" }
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
 * Detect a Standard Schema v1 value (supports both object and callable schemas like ArkType).
 */
export function isStandardSchema(x: unknown): x is StandardSchemaV1 {
  if (!x || (typeof x !== "object" && typeof x !== "function")) return false
  const std = (x as { "~standard"?: unknown })["~standard"]
  return isPlainRecord(std) && std.version === 1 && typeof std.validate === "function"
}
