/**
 * @hyper/openapi-zod — SchemaConverter for Zod v3 and v4 (including zod/v4-mini).
 *
 *   import { zodConverter } from "@hyper/openapi-zod"
 *   openapiHandlers(app, { converters: [zodConverter] })
 *
 * Prefers Zod v4's native Standard JSON Schema v1 (`~standard.jsonSchema`,
 * preserving formats, regexes, min/max constraints, etc.) and falls back to
 * structural `_def` / `_zod.def` walking for Zod v3 without pulling Zod in at
 * import-time.
 */

import { type JsonSchema, type SchemaConverter, standardJsonSchemaConverter } from "@hyper/openapi"

interface ZodDef {
  readonly typeName?: string
  readonly type?: string
  readonly [k: string]: unknown
}

interface ZodLike {
  readonly _def?: ZodDef
  readonly _zod?: { readonly def?: ZodDef }
  readonly parse?: (...a: unknown[]) => unknown
  readonly safeParse?: (...a: unknown[]) => unknown
}

function getDef(s: ZodLike): ZodDef | undefined {
  return s._def ?? s._zod?.def
}

function isZod(s: unknown): s is ZodLike {
  if (!s || typeof s !== "object") return false
  const x = s as ZodLike
  const def = getDef(x)
  if (!def || typeof def !== "object") return false
  return typeof x.parse === "function" || typeof x.safeParse === "function" || "_zod" in x
}

function defName(def: ZodDef): string | undefined {
  return (def.typeName ?? def.type) as string | undefined
}

function toJson(schema: ZodLike): JsonSchema {
  const def = getDef(schema)
  if (!def) return {}
  const name = defName(def)
  switch (name) {
    case "ZodString":
    case "string":
      return { type: "string" }
    case "ZodNumber":
    case "number":
      return { type: "number" }
    case "ZodBoolean":
    case "boolean":
      return { type: "boolean" }
    case "ZodLiteral":
    case "literal":
      return { const: (def as { value: unknown }).value }
    case "ZodEnum":
    case "enum": {
      const v = def as { values?: readonly unknown[]; entries?: Record<string, unknown> }
      const values = v.values ?? (v.entries ? Object.values(v.entries) : [])
      return { enum: values }
    }
    case "ZodArray":
    case "array": {
      const v = def as unknown as { type?: ZodLike; element?: ZodLike }
      const inner = v.type ?? v.element
      return { type: "array", ...(inner && { items: toJson(inner) }) }
    }
    case "ZodObject":
    case "object": {
      const shapeFn = (def as { shape?: () => Record<string, ZodLike> }).shape
      const shape =
        typeof shapeFn === "function"
          ? shapeFn()
          : ((def as { shape?: Record<string, ZodLike> }).shape ?? {})
      const properties: Record<string, JsonSchema> = {}
      const required: string[] = []
      for (const [k, v] of Object.entries(shape)) {
        const inner = toJson(v)
        properties[k] = inner
        const vDef = getDef(v)
        const innerName = vDef ? defName(vDef) : undefined
        if (
          innerName !== "ZodOptional" &&
          innerName !== "optional" &&
          innerName !== "ZodDefault" &&
          innerName !== "default"
        ) {
          required.push(k)
        }
      }
      return {
        type: "object",
        properties,
        ...(required.length > 0 && { required }),
      }
    }
    case "ZodOptional":
    case "optional": {
      const inner = (def as { innerType: ZodLike }).innerType
      return toJson(inner)
    }
    case "ZodNullable":
    case "nullable": {
      const inner = (def as { innerType: ZodLike }).innerType
      const j = toJson(inner)
      const t = j.type
      return { ...j, type: Array.isArray(t) ? [...t, "null"] : t ? [t as string, "null"] : "null" }
    }
    case "ZodDefault":
    case "default": {
      const inner = (def as { innerType: ZodLike }).innerType
      const rawDefault = (def as { defaultValue?: unknown }).defaultValue
      const defaultValue =
        typeof rawDefault === "function" ? (rawDefault as () => unknown)() : rawDefault
      return { ...toJson(inner), default: defaultValue }
    }
    case "ZodUnion":
    case "union": {
      const options = (def as { options: readonly ZodLike[] }).options
      return { anyOf: options.map(toJson) }
    }
    case "ZodFile":
    case "file":
      return { type: "string", format: "binary", contentEncoding: "binary" }
    default:
      return {}
  }
}

export const zodConverter: SchemaConverter = {
  name: "zod",
  canHandle: isZod,
  toJsonSchema: (s, side) =>
    standardJsonSchemaConverter.canHandle(s)
      ? standardJsonSchemaConverter.toJsonSchema(s, side)
      : toJson(s as ZodLike),
}
