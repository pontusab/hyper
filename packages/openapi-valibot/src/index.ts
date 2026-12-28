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
  readonly default?: unknown
  readonly wrapped?: ValibotSchema
  readonly entries?: Readonly<Record<string, ValibotSchema>>
  readonly item?: ValibotSchema
  readonly items?: readonly ValibotSchema[]
  readonly value?: ValibotSchema
  readonly rest?: ValibotSchema
  readonly options?: readonly unknown[]
  readonly literal?: unknown
  readonly pipe?: readonly ValibotPipeItem[]
  readonly [k: string]: unknown
}

interface ValibotPipeItem {
  readonly kind: "schema" | "validation" | "transformation" | "metadata"
  readonly type: string
  readonly requirement?: unknown
  readonly title?: unknown
  readonly description?: unknown
  readonly examples?: unknown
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
const SHAPE_PRESERVING: Readonly<Record<string, true>> = {
  trim: true,
  trim_start: true,
  trim_end: true,
  to_lower_case: true,
  to_upper_case: true,
  normalize: true,
  readonly: true,
  brand: true,
  flavor: true,
}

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
  const format = Object.hasOwn(FORMATS, item.type) ? FORMATS[item.type] : undefined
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
  const root = pipe[0]
  if (!isValibot(root)) return {}
  const out: JsonSchema = { ...toJson(root) }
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
      const coerced = Object.hasOwn(COERCED, item.type) ? COERCED[item.type] : undefined
      if (coerced !== undefined && Object.keys(out).length === 0) out.type = coerced
      else if (!Object.hasOwn(SHAPE_PRESERVING, item.type)) describesInput = false
    }
  }
  return out
}

function isOptional(v: ValibotSchema): boolean {
  return v.type === "optional" || v.type === "exact_optional" || v.type === "nullish"
}

function wrappedToJson(v: ValibotSchema): JsonSchema {
  if (!v.wrapped) return {}
  const j = toJson(v.wrapped)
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
  const entries = v.entries ?? {}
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
    ...(v.type === "object_with_rest" &&
      v.rest !== undefined && {
        additionalProperties: toJson(v.rest),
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
      return { const: v.literal }
    case "picklist":
    case "enum":
      return { enum: v.options ?? [] }
    case "array":
      return v.item ? { type: "array", items: toJson(v.item) } : { type: "array" }
    case "tuple": {
      const items = v.items ?? []
      return { type: "array", prefixItems: items.map(toJson), minItems: items.length }
    }
    case "record":
      return v.value
        ? { type: "object", additionalProperties: toJson(v.value) }
        : { type: "object" }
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
      return v.wrapped ? toJson(v.wrapped) : {}
    case "non_nullable":
    case "non_nullish": {
      const inner = v.wrapped
      if (!inner) return {}
      const allowsNull = inner.type === "nullable" || inner.type === "nullish"
      return allowsNull ? wrappedToJson(inner) : toJson(inner)
    }
    case "union":
    case "variant":
      return { anyOf: (v.options ?? []).filter(isValibot).map(toJson) }
    case "intersect":
      return { allOf: (v.options ?? []).filter(isValibot).map(toJson) }
    case "file":
    case "blob":
      return { type: "string", format: "binary", contentEncoding: "binary" }
    case "instance": {
      const cls = v.class
      if (cls === File || cls === Blob) {
        return { type: "string", format: "binary", contentEncoding: "binary" }
      }
      return {}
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
