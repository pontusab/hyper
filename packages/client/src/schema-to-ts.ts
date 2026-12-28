/** JSON Schema to TypeScript, for the inputs and results of generated client methods. */

export type JsonSchema = Readonly<Record<string, unknown>>

const PRIMITIVES: Readonly<Record<string, string>> = {
  string: "string",
  number: "number",
  integer: "number",
  boolean: "boolean",
  null: "null",
}

/** Anything it can't express becomes `unknown`, so a valid call is never a type error. */
export function schemaToTs(schema: JsonSchema): string {
  const defs: Record<string, JsonSchema> = {}
  if (isRecord(schema.$defs)) Object.assign(defs, schema.$defs)
  if (isRecord(schema.definitions)) Object.assign(defs, schema.definitions)
  if (isRecord(schema.components) && isRecord(schema.components.schemas)) {
    Object.assign(defs, schema.components.schemas)
  }
  return convert(schema, defs, [])
}

function refName(ref: string): string {
  if (ref.startsWith("#/$defs/")) return ref.slice("#/$defs/".length)
  if (ref.startsWith("#/definitions/")) return ref.slice("#/definitions/".length)
  if (ref.startsWith("#/components/schemas/")) return ref.slice("#/components/schemas/".length)
  return ""
}

function convert(
  schema: unknown,
  defs: Readonly<Record<string, JsonSchema>>,
  refs: readonly string[],
): string {
  if (schema === null || typeof schema !== "object") return "unknown"
  const s = schema as JsonSchema
  const each = (value: unknown): string[] => (value as unknown[]).map((v) => convert(v, defs, refs))

  if (typeof s.$ref === "string") {
    const name = refName(s.$ref)
    // A recursive type would need a named declaration.
    if (!Object.hasOwn(defs, name) || refs.includes(name)) return "unknown"
    return convert(defs[name], defs, [...refs, name])
  }
  if ("const" in s) return literal(s.const)
  if (Array.isArray(s.enum)) return union(s.enum.map(literal))
  if (Array.isArray(s.anyOf)) return union(each(s.anyOf))
  if (Array.isArray(s.oneOf)) return union(each(s.oneOf))
  if (Array.isArray(s.allOf)) return each(s.allOf).map(parens).join(" & ") || "unknown"
  if (Array.isArray(s.type)) return union(s.type.map((type) => convert({ ...s, type }, defs, refs)))
  if ((s.type === "string" && s.format === "binary") || s.contentEncoding === "binary") {
    return "Blob | File"
  }
  if (s.type === "array") {
    if (Array.isArray(s.prefixItems) && s.items === undefined) {
      return `[${each(s.prefixItems).join(", ")}]`
    }
    return `Array<${convert(s.items, defs, refs)}>`
  }
  if (s.type === "object") return objectType(s, (v) => convert(v, defs, refs))
  return Object.hasOwn(PRIMITIVES, String(s.type)) ? PRIMITIVES[String(s.type)]! : "unknown"
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function objectType(s: JsonSchema, toTs: (v: unknown) => string): string {
  const props = isRecord(s.properties) ? Object.entries(s.properties) : []
  const extra = s.additionalProperties
  if (props.length === 0) {
    const value = isRecord(extra) ? toTs(extra) : "unknown"
    return `Record<string, ${value}>`
  }
  const required = new Set(
    Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === "string") : [],
  )
  return `{ ${props
    .map(([k, v]) => `${JSON.stringify(k)}${required.has(k) ? "" : "?"}: ${toTs(v)}`)
    .join("; ")} }`
}

function literal(value: unknown): string {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return JSON.stringify(value)
  }
  return "unknown"
}

function union(types: readonly string[]): string {
  if (types.length === 0 || types.includes("unknown")) return "unknown"
  return [...new Set(types)].join(" | ")
}

function parens(type: string): string {
  return type.includes("|") ? `(${type})` : type
}
