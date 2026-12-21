/**
 * Effect Schema integration for Hyper.
 *
 *  - `effectSchema(schema)` — adapts an Effect `Schema` into a `StandardSchemaV1`
 *    so it works anywhere in `@hyper/core` (routes, `new Hyper()`, `env()`).
 *  - `effectSchemaConverter` — `@hyper/openapi`-compatible `SchemaConverter`
 *    powered by Effect's built-in `Schema.toJsonSchemaDocument`.
 *  - `toStandardSchema(input)` — internal/public helper that passes through
 *    existing `StandardSchemaV1` schemas untouched and wraps raw Effect Schemas
 *    once at route registration time (zero per-request overhead).
 */

import { type StandardSchemaV1, isStandardSchema } from "@hyper/core"
import { Schema } from "effect"

/** Any Effect Schema whose decoding requires no external services (`RD = never`). */
export type EffectDecoderSchema<T = unknown> = Schema.Decoder<T, never>

/** Union accepted by `EffectHyper` and `effectRoute` schema slots. */
export type EffectOrStandardSchema = StandardSchemaV1 | EffectDecoderSchema<unknown>

/**
 * Infer the validated output type from either an Effect `Schema` or any
 * `StandardSchemaV1` (Zod, Valibot, ArkType, etc.), falling back when omitted.
 */
export type InferEffectOrStandard<S, Fallback> =
  S extends StandardSchemaV1<unknown, infer O>
    ? O
    : S extends { readonly Type: infer T }
      ? T
      : Fallback

/** WeakMap preserving the original Effect Schema for OpenAPI JSON Schema export. */
const WRAPPED_EFFECT_SCHEMAS = new WeakMap<object, EffectDecoderSchema<unknown>>()

/** Narrowing guard for Effect `Schema` values. */
export function isEffectSchema(u: unknown): u is EffectDecoderSchema<unknown> {
  return Schema.isSchema(u)
}

/**
 * Convert an Effect `Schema` into a `StandardSchemaV1` + `StandardJSONSchemaV1`
 * compatible with every Hyper validation surface (`params`, `query`, `body`,
 * `headers`, `env`) AND automatic `@hyper/openapi` Draft 2020-12 projection
 * (even without explicitly passing `effectSchemaConverter`).
 */
export function effectSchema<S extends EffectDecoderSchema<unknown>>(
  schema: S,
): StandardSchemaV1<S["Encoded"], S["Type"]> & S {
  const std = Schema.toStandardSchemaV1(schema)
  // Attach Standard JSON Schema v1 lazily so `@hyper/openapi` auto-converts
  // Effect schemas without extra configuration and without upfront cost.
  const stdMeta = (std as unknown as { "~standard": Record<string, unknown> })["~standard"]
  if (stdMeta && typeof stdMeta === "object" && !("jsonSchema" in stdMeta)) {
    const rawTop = schema as unknown as Schema.Top
    let cachedJs:
      | {
          readonly input: (opts: { readonly target: string }) => Record<string, unknown>
          readonly output: (opts: { readonly target: string }) => Record<string, unknown>
        }
      | undefined
    const getJs = () => {
      if (cachedJs === undefined) {
        const sjs = Schema.toStandardJSONSchemaV1(rawTop) as unknown as {
          readonly "~standard": {
            readonly jsonSchema: {
              readonly input: (opts: { readonly target: string }) => Record<string, unknown>
              readonly output: (opts: { readonly target: string }) => Record<string, unknown>
            }
          }
        }
        cachedJs = sjs["~standard"].jsonSchema
      }
      return cachedJs
    }
    try {
      Object.defineProperty(stdMeta, "jsonSchema", {
        enumerable: true,
        configurable: true,
        get: getJs,
      })
    } catch {
      // Frozen `~standard` object: `WRAPPED_EFFECT_SCHEMAS` still handles `effectSchemaConverter`.
    }
  }
  WRAPPED_EFFECT_SCHEMAS.set(std as object, schema)
  return std as unknown as StandardSchemaV1<S["Encoded"], S["Type"]> & S
}

/**
 * Accept either a `StandardSchemaV1` or a raw Effect `Schema` and return a
 * `StandardSchemaV1`. Called once at route registration time.
 */
export function toStandardSchema(schema: EffectOrStandardSchema): StandardSchemaV1 {
  if (isStandardSchema(schema)) return schema
  if (isEffectSchema(schema)) return effectSchema(schema)
  return schema as unknown as StandardSchemaV1
}

/** Structural mirror of `@hyper/openapi`'s `SchemaConverter` (avoids hard dep). */
export interface EffectOpenApiConverter {
  readonly name: string
  readonly canHandle: (s: unknown) => boolean
  readonly toJsonSchema: (s: unknown) => Record<string, unknown>
}

/**
 * OpenAPI 3.1 `SchemaConverter` for Effect `Schema` (both raw Effect Schemas
 * and `effectSchema(...)`-wrapped Standard Schemas).
 *
 * Pass `[effectSchemaConverter]` in `openapiHandlers(app, { converters: [...] })`
 * when generating an OpenAPI 3.1 document.
 */
export const effectSchemaConverter: EffectOpenApiConverter = {
  name: "effect-schema",
  canHandle(s: unknown): boolean {
    if (s === null || (typeof s !== "object" && typeof s !== "function")) return false
    if (WRAPPED_EFFECT_SCHEMAS.has(s as object)) return true
    if (Schema.isSchema(s)) return true
    const std = (s as { "~standard"?: { vendor?: unknown } })["~standard"]
    return std !== undefined && std.vendor === "effect" && "ast" in s
  },
  toJsonSchema(s: unknown): Record<string, unknown> {
    const raw =
      s !== null &&
      (typeof s === "object" || typeof s === "function") &&
      WRAPPED_EFFECT_SCHEMAS.has(s as object)
        ? WRAPPED_EFFECT_SCHEMAS.get(s as object)!
        : (s as Schema.Top)
    const doc = Schema.toJsonSchemaDocument(raw)
    const rawObj = doc.schema as Record<string, unknown>
    const schemaObj =
      "$schema" in rawObj
        ? Object.fromEntries(Object.entries(rawObj).filter(([k]) => k !== "$schema"))
        : rawObj
    if (doc.definitions && Object.keys(doc.definitions).length > 0) {
      return { ...schemaObj, $defs: doc.definitions }
    }
    return schemaObj
  },
}
