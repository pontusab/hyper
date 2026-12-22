/**
 * @hyper/openapi-valibot — SchemaConverter for Valibot schemas.
 *
 * Valibot schemas are plain objects with a `kind: "schema"` marker plus
 * `type` field (e.g. "object", "string", "array", "union", "optional").
 * `v.pipe(...)` adds a `pipe` array holding the root schema followed by its
 * validations, transformations, and metadata.
 *
 * Describes the *input* side, i.e. what a client sends.
 */

import { type JsonSchema, type SchemaConverter, standardJsonSchemaConverter } from "@hyper/openapi"

interface ValibotSchema {
  readonly kind: "schema"
  readonly type: string
  readonly expects?: string
  readonly pipe?: readonly ValibotPipeItem[]
  readonly [k: string]: unknown
}

interface ValibotPipeItem {
  readonly kind: "schema" | "validation" | "transformation" | "metadata"
  readonly type: string
  readonly requirement?: unknown
  readonly [k: string]: unknown
}

function isValibot(s: unknown): s is ValibotSchema {
  if (!s || typeof s !== "object") return false
  const x = s as Record<string, unknown>
  return x.kind === "schema" && typeof x.type === "string"
}

const FORMATS: Readonly<Record<string, string>> = {
  email: "email",
  rfc_email: "email",
  url: "uri",
  uuid: "uuid",
  ipv4: "ipv4",
  ipv6: "ipv6",
  iso_date: "date",
  iso_timestamp: "date-time",
}

/** Transformations whose output has the same shape as their input. */
const SHAPE_PRESERVING: ReadonlySet<string> = new Set([
  "trim",
  "trim_start",
  "trim_end",
  "to_lower_case",
  "to_upper_case",
  "normalize",
  "readonly",
  "brand",
  "flavor",
])

/** `v.pipe(v.unknown(), v.toNumber())` accepts anything, so document the target type. */
const COERCED: Readonly<Record<string, string>> = {
  to_number: "number",
  to_string: "string",
  to_boolean: "boolean",
}

function applyValidation(out: JsonSchema, item: ValibotPipeItem): void {
  const req = item.requirement
  const isArray = out.type === "array"
  const isNumber = out.type === "number" || out.type === "integer"
  const format = FORMATS[item.type]
  if (format !== undefined) {
    out.format = format
    return
  }
  switch (item.type) {
    case "integer":
    case "safe_integer":
      out.type = "integer"
      return
    case "non_empty":
      out[isArray ? "minItems" : "minLength"] = 1
      return
    case "regex":
      // JSON Schema patterns have no flags; dropping `i` or `m` would document a different rule.
      if (req instanceof RegExp && /^[uv]?$/.test(req.flags)) out.pattern = req.source
      return
  }
  if (typeof req !== "number") return
  switch (item.type) {
    case "min_length":
      out[isArray ? "minItems" : "minLength"] = req
      return
    case "max_length":
      out[isArray ? "maxItems" : "maxLength"] = req
      return
    case "length":
      out[isArray ? "minItems" : "minLength"] = req
      out[isArray ? "maxItems" : "maxLength"] = req
      return
  }
  if (!isNumber) return
  switch (item.type) {
    case "min_value":
      out.minimum = req
      return
    case "max_value":
      out.maximum = req
      return
    case "gt_value":
      out.exclusiveMinimum = req
      return
    case "lt_value":
      out.exclusiveMaximum = req
      return
    case "multiple_of":
      out.multipleOf = req
      return
  }
}

function applyMetadata(out: JsonSchema, item: ValibotPipeItem): void {
  if (item.type === "title") out.title = item.title
  else if (item.type === "description") out.description = item.description
  else if (item.type === "examples") out.examples = item.examples
}

function pipeToJson(pipe: readonly ValibotPipeItem[]): JsonSchema {
  const out: JsonSchema = { ...toJson(pipe[0] as unknown as ValibotSchema) }
  // Once a transformation changes the shape, later checks describe the output, not the input.
  let describesInput = true
  for (let i = 1; i < pipe.length; i++) {
    const item = pipe[i]!
    if (item.kind === "metadata") {
      applyMetadata(out, item)
    } else if (!describesInput) {
      continue
    } else if (item.kind === "validation") {
      applyValidation(out, item)
    } else if (item.kind === "transformation") {
      const coerced = COERCED[item.type]
      if (coerced !== undefined && Object.keys(out).length === 0) out.type = coerced
      else if (!SHAPE_PRESERVING.has(item.type)) describesInput = false
    }
  }
  return out
}

function isOptional(v: ValibotSchema): boolean {
  return v.type === "optional" || v.type === "exact_optional" || v.type === "nullish"
}

function wrappedToJson(v: ValibotSchema): JsonSchema {
  const j = toJson((v as unknown as { wrapped: ValibotSchema }).wrapped)
  const fallback = v.default
  return fallback === undefined || typeof fallback === "function" ? j : { ...j, default: fallback }
}

function nullable(j: JsonSchema): JsonSchema {
  const t = j.type
  if (Array.isArray(t)) return { ...j, type: [...t, "null"] }
  if (typeof t === "string") return { ...j, type: [t, "null"] }
  if (Object.keys(j).length === 0) return j
  // Enums, consts, and unions carry no `type`, so null has to be its own branch.
  const { default: fallback, ...rest } = j
  return {
    anyOf: [rest, { type: "null" }],
    ...(fallback !== undefined && { default: fallback }),
  }
}

function objectToJson(v: ValibotSchema): JsonSchema {
  const entries = (v as unknown as { entries: Record<string, ValibotSchema> }).entries
  const properties: Record<string, JsonSchema> = {}
  const required: string[] = []
  for (const [k, sub] of Object.entries(entries)) {
    properties[k] = toJson(sub)
    if (!isOptional(sub)) required.push(k)
  }
  return {
    type: "object",
    properties,
    ...(required.length > 0 && { required }),
    ...(v.type === "strict_object" && { additionalProperties: false }),
    ...(v.type === "object_with_rest" && {
      additionalProperties: toJson((v as unknown as { rest: ValibotSchema }).rest),
    }),
  }
}

function toJson(v: ValibotSchema): JsonSchema {
  if (v.pipe !== undefined && v.pipe.length > 0) return pipeToJson(v.pipe)
  switch (v.type) {
    case "string":
      return { type: "string" }
    case "number":
      return { type: "number" }
    case "boolean":
      return { type: "boolean" }
    case "null":
      return { type: "null" }
    case "literal":
      return { const: (v as unknown as { literal: unknown }).literal }
    case "picklist":
    case "enum":
      return { enum: (v as unknown as { options: readonly unknown[] }).options }
    case "array": {
      const item = (v as unknown as { item: ValibotSchema }).item
      return { type: "array", items: toJson(item) }
    }
    case "tuple": {
      const items = (v as unknown as { items: readonly ValibotSchema[] }).items
      return { type: "array", prefixItems: items.map(toJson), minItems: items.length }
    }
    case "record": {
      const value = (v as unknown as { value: ValibotSchema }).value
      return { type: "object", additionalProperties: toJson(value) }
    }
    case "object":
    case "loose_object":
    case "strict_object":
    case "object_with_rest":
      return objectToJson(v)
    case "optional":
    case "exact_optional":
      return wrappedToJson(v)
    case "nullable":
    case "nullish":
      return nullable(wrappedToJson(v))
    case "non_optional":
      return toJson((v as unknown as { wrapped: ValibotSchema }).wrapped)
    case "non_nullable":
    case "non_nullish": {
      const inner = (v as unknown as { wrapped: ValibotSchema }).wrapped
      const allowsNull = inner.type === "nullable" || inner.type === "nullish"
      return allowsNull ? wrappedToJson(inner) : toJson(inner)
    }
    case "union":
    case "variant": {
      const opts = (v as unknown as { options: readonly ValibotSchema[] }).options
      return { anyOf: opts.map(toJson) }
    }
    case "intersect": {
      const opts = (v as unknown as { options: readonly ValibotSchema[] }).options
      return { allOf: opts.map(toJson) }
    }
    default:
      return {}
  }
}

export const valibotConverter: SchemaConverter = {
  name: "valibot",
  canHandle: isValibot,
  toJsonSchema: (s, side) =>
    standardJsonSchemaConverter.canHandle(s)
      ? standardJsonSchemaConverter.toJsonSchema(s, side)
      : toJson(s as ValibotSchema),
}
