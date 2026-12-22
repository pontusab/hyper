/**
 * Convert a Hyper app's route list into an OpenAPI 3.1 / 3.2 document,
 * threading schemas through registered `SchemaConverter`s and built-in
 * Standard JSON Schema v1 (`~standard.jsonSchema`).
 *
 * Hoists embedded `$defs` / `definitions` and recursive root self-references
 * (`"$ref": "#"`) into `components.schemas` with collision-free naming so every
 * JSON Pointer resolves validly against the OpenAPI document root.
 */

import type { HyperApp, Route, RouteExample, StandardSchemaV1 } from "@hyper/core"
import {
  type JsonSchema,
  type SchemaConverter,
  firstConverter,
  stripJsonSchemaDialect,
} from "./converter.ts"

/** Supported OpenAPI Specification versions (defaults to `"3.1.0"`). */
export type OpenAPIVersion = "3.1.0" | "3.1.1" | "3.2.0"

const DEFAULT_JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema"
const PATH_PARAM = /:([A-Za-z0-9_]+)/g

export interface GenerateConfig {
  readonly title?: string
  readonly version?: string
  readonly description?: string
  /** OpenAPI specification version to emit. Default: `"3.1.0"`. */
  readonly openapiVersion?: OpenAPIVersion
  /** Explicit JSON Schema dialect URI (emitted automatically for `"3.2.0"`). */
  readonly jsonSchemaDialect?: string
  readonly servers?: readonly { url: string; description?: string }[]
  readonly converters?: readonly SchemaConverter[]
}

export interface OpenAPIDoc {
  readonly openapi: OpenAPIVersion
  readonly jsonSchemaDialect?: string
  readonly info: { title: string; version: string; description?: string }
  readonly servers?: readonly { url: string; description?: string }[]
  readonly paths: Record<string, Record<string, OpenAPIOperation>>
  readonly components?: { schemas?: Record<string, JsonSchema> }
}

interface OpenAPIOperation {
  readonly operationId?: string
  readonly summary?: string
  readonly description?: string
  readonly tags?: readonly string[]
  readonly deprecated?: boolean
  readonly parameters?: readonly OpenAPIParam[]
  readonly requestBody?: {
    readonly required?: boolean
    readonly content: Record<string, { schema: JsonSchema; examples?: Record<string, unknown> }>
  }
  readonly responses: Record<
    string,
    { description: string; content?: Record<string, { schema?: JsonSchema; example?: unknown }> }
  >
  readonly "x-sunset"?: string
  readonly "x-version"?: string
}

interface OpenAPIParam {
  readonly name: string
  readonly in: "path" | "query" | "header"
  readonly required: boolean
  readonly schema?: JsonSchema
}

interface ComponentRegistry {
  readonly schemas: Record<string, JsonSchema>
  readonly digests: Map<string, string>
}

export function generate(app: HyperApp, cfg: GenerateConfig = {}): OpenAPIDoc {
  const converters = cfg.converters ?? []
  const openapiVersion: OpenAPIVersion = cfg.openapiVersion ?? "3.1.0"
  const dialect =
    cfg.jsonSchemaDialect ?? (openapiVersion === "3.2.0" ? DEFAULT_JSON_SCHEMA_DIALECT : undefined)
  const registry: ComponentRegistry = { schemas: {}, digests: new Map() }
  const paths: Record<string, Record<string, OpenAPIOperation>> = {}

  for (const r of app.routeList) {
    if (r.meta.internal) continue
    const p = toOpenApiPath(r.path)
    const operation = buildOperation(r, converters, registry)
    if (!paths[p]) paths[p] = {}
    paths[p][r.method.toLowerCase()] = operation
  }

  const hasComponents = Object.keys(registry.schemas).length > 0
  return {
    openapi: openapiVersion,
    ...(dialect !== undefined && { jsonSchemaDialect: dialect }),
    info: {
      title: cfg.title ?? "Hyper API",
      version: cfg.version ?? "0.0.0",
      ...(cfg.description !== undefined && { description: cfg.description }),
    },
    ...(cfg.servers && { servers: cfg.servers }),
    paths,
    ...(hasComponents && { components: { schemas: registry.schemas } }),
  }
}

function toOpenApiPath(path: string): string {
  return path.replace(PATH_PARAM, "{$1}")
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function sanitizeSchemaName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^_+|_+$/g, "")
  return cleaned.length > 0 ? cleaned : "Schema"
}

function allocateComponentName(registry: ComponentRegistry, preferred: string): string {
  const base = sanitizeSchemaName(preferred)
  if (!(base in registry.schemas)) return base
  let n = 2
  while (`${base}_${n}` in registry.schemas) n++
  return `${base}_${n}`
}

function rewriteRefs(value: unknown, mapRef: (ref: string) => string): unknown {
  if (Array.isArray(value)) return value.map((item) => rewriteRefs(item, mapRef))
  if (!isPlainRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (k === "$ref" && typeof v === "string") {
      out[k] = mapRef(v)
    } else {
      out[k] = rewriteRefs(v, mapRef)
    }
  }
  return out
}

function hasRootSelfRef(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasRootSelfRef)
  if (!isPlainRecord(value)) return false
  if (value.$ref === "#") return true
  for (const v of Object.values(value)) {
    if (hasRootSelfRef(v)) return true
  }
  return false
}

function hoistSchema(raw: JsonSchema, registry: ComponentRegistry, hintName: string): JsonSchema {
  let schema = stripJsonSchemaDialect(raw)

  // Hoist Draft 2020-12 `$defs` or Draft-07 `definitions` into `components.schemas`.
  const defsObj = isPlainRecord(schema.$defs)
    ? schema.$defs
    : isPlainRecord(schema.definitions)
      ? schema.definitions
      : undefined

  if (defsObj) {
    const entries = Object.entries(defsObj).filter(([, v]) => isPlainRecord(v)) as [
      string,
      JsonSchema,
    ][]
    if (entries.length > 0) {
      // Allocate deterministic names first so mutually recursive `$defs` rewrite consistently.
      const nameMap = new Map<string, string>()
      const pending: { oldName: string; targetName: string; def: JsonSchema }[] = []

      for (const [oldName, def] of entries) {
        const cleanedDef = stripJsonSchemaDialect(def)
        const normalizedPreview = rewriteRefs(cleanedDef, (ref) => {
          for (const prefix of ["#/$defs/", "#/definitions/"] as const) {
            if (ref.startsWith(prefix)) {
              const tailIdx = ref.indexOf("/", prefix.length)
              const key = tailIdx < 0 ? ref.slice(prefix.length) : ref.slice(prefix.length, tailIdx)
              const tail = tailIdx < 0 ? "" : ref.slice(tailIdx)
              if (key === oldName) return `#/__SELF__${tail}`
              return `#/components/schemas/${nameMap.get(key) ?? sanitizeSchemaName(key)}${tail}`
            }
          }
          return ref
        })
        const existingByDigest = registry.digests.get(JSON.stringify(normalizedPreview))
        if (existingByDigest !== undefined) {
          nameMap.set(oldName, existingByDigest)
        } else {
          const targetName = allocateComponentName(registry, oldName)
          nameMap.set(oldName, targetName)
          // Reserve slot immediately so sibling entries cannot collide.
          registry.schemas[targetName] = {}
          pending.push({ oldName, targetName, def: cleanedDef })
        }
      }

      const mapDefRef = (ref: string): string => {
        for (const prefix of ["#/$defs/", "#/definitions/"] as const) {
          if (ref.startsWith(prefix)) {
            const tailIdx = ref.indexOf("/", prefix.length)
            const key = tailIdx < 0 ? ref.slice(prefix.length) : ref.slice(prefix.length, tailIdx)
            const tail = tailIdx < 0 ? "" : ref.slice(tailIdx)
            const mapped = nameMap.get(key)
            if (mapped !== undefined) return `#/components/schemas/${mapped}${tail}`
          }
        }
        return ref
      }

      for (const { targetName, def } of pending) {
        const rewritten = rewriteRefs(def, mapDefRef) as JsonSchema
        registry.schemas[targetName] = rewritten
        const selfPrefix = `#/components/schemas/${targetName}`
        const normalizedStored = rewriteRefs(rewritten, (ref) =>
          ref === selfPrefix || ref.startsWith(`${selfPrefix}/`)
            ? `#/__SELF__${ref.slice(selfPrefix.length)}`
            : ref,
        )
        registry.digests.set(JSON.stringify(normalizedStored), targetName)
      }

      const rest: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(schema)) {
        if (k !== "$defs" && k !== "definitions") rest[k] = v
      }
      schema = rewriteRefs(rest, mapDefRef) as JsonSchema
    }
  }

  // Hoist root self-references (`"$ref": "#"`, e.g. Zod v4 recursive schemas).
  if (hasRootSelfRef(schema)) {
    const normalized = rewriteRefs(schema, (ref) => (ref === "#" ? "#/__SELF__" : ref))
    const digestKey = JSON.stringify(normalized)
    const existing = registry.digests.get(digestKey)
    if (existing !== undefined) {
      return { $ref: `#/components/schemas/${existing}` }
    }
    const targetName = allocateComponentName(registry, hintName)
    registry.schemas[targetName] = rewriteRefs(schema, (ref) =>
      ref === "#" ? `#/components/schemas/${targetName}` : ref,
    ) as JsonSchema
    registry.digests.set(digestKey, targetName)
    return { $ref: `#/components/schemas/${targetName}` }
  }

  return schema
}

function convertSchema(
  converters: readonly SchemaConverter[],
  schema: unknown,
  registry: ComponentRegistry,
  hintName: string,
  side?: "output",
): JsonSchema {
  const raw = firstConverter(converters, schema).toJsonSchema(schema, side)
  return hoistSchema(raw, registry, hintName)
}

function resolveObjectSchema(
  js: JsonSchema,
  registry: ComponentRegistry,
): { properties: Record<string, JsonSchema>; required: ReadonlySet<string> } | undefined {
  let target: JsonSchema = js
  if (typeof target.$ref === "string" && target.$ref.startsWith("#/components/schemas/")) {
    const key = target.$ref.slice("#/components/schemas/".length)
    const resolved = registry.schemas[key]
    if (resolved) target = resolved
  }
  if (!isPlainRecord(target.properties)) return undefined
  const properties: Record<string, JsonSchema> = {}
  for (const [k, v] of Object.entries(target.properties)) {
    if (isPlainRecord(v)) properties[k] = v
  }
  const required = new Set<string>(
    Array.isArray(target.required)
      ? target.required.filter((k): k is string => typeof k === "string")
      : [],
  )
  return { properties, required }
}

function appendObjectParameters(
  target: OpenAPIParam[],
  location: "query" | "header",
  schema: unknown,
  converters: readonly SchemaConverter[],
  registry: ComponentRegistry,
  hintName: string,
): void {
  const js = convertSchema(converters, schema, registry, hintName)
  const obj = resolveObjectSchema(js, registry)
  if (!obj) return
  for (const [name, sub] of Object.entries(obj.properties)) {
    target.push({
      name,
      in: location,
      required: obj.required.has(name),
      schema: sub,
    })
  }
}

function routeHintBase(r: Route): string {
  if (r.meta.name) return r.meta.name
  return `${r.method.toLowerCase()}_${r.path.replace(/[^A-Za-z0-9]+/g, "_")}`
}

function buildOperation(
  r: Route,
  converters: readonly SchemaConverter[],
  registry: ComponentRegistry,
): OpenAPIOperation {
  const hint = routeHintBase(r)
  const parameters: OpenAPIParam[] = []
  let paramProps: Record<string, JsonSchema> | undefined
  if (r.params) {
    const js = convertSchema(converters, r.params, registry, `${hint}_Params`)
    paramProps = resolveObjectSchema(js, registry)?.properties
  }
  const seenPathParams = new Set<string>()
  for (const match of r.path.matchAll(PATH_PARAM)) {
    const name = match[1]!
    if (seenPathParams.has(name)) continue
    seenPathParams.add(name)
    const sub = paramProps?.[name]
    parameters.push({
      name,
      in: "path",
      required: true,
      schema: sub ?? { type: "string" },
    })
  }
  if (r.query) {
    appendObjectParameters(parameters, "query", r.query, converters, registry, `${hint}_Query`)
  }
  if (r.headers) {
    appendObjectParameters(parameters, "header", r.headers, converters, registry, `${hint}_Headers`)
  }

  let requestBody: OpenAPIOperation["requestBody"]
  if (r.body) {
    const schema = convertSchema(converters, r.body, registry, `${hint}_Body`)
    const examples = buildBodyExamples(r.meta.examples as readonly RouteExample[] | undefined)
    requestBody = {
      ...(!acceptsMissing(r.body) && { required: true }),
      content: {
        "application/json": {
          schema,
          ...(examples && { examples }),
        },
      },
    }
  }

  const responseExamples = buildResponseExamples(
    r.meta.examples as readonly RouteExample[] | undefined,
  )
  const responses: OpenAPIOperation["responses"] = {}
  const declared = Object.entries(r.responses ?? {})
  for (const [status, schema] of declared) {
    responses[status] = {
      description: "success",
      content: {
        "application/json": {
          schema: convertSchema(
            converters,
            schema,
            registry,
            `${hint}_Response_${status}`,
            "output",
          ),
        },
      },
    }
  }
  if (declared.length === 0) responses["200"] = { description: "success" }
  if (responseExamples !== undefined) {
    // Integer keys iterate in ascending order, so this is the lowest declared status.
    const first = Object.values(responses)[0]!
    first.content = {
      "application/json": { ...first.content?.["application/json"], example: responseExamples },
    }
  }

  if (r.throws) {
    for (const [status, schema] of Object.entries(r.throws)) {
      responses[status] = {
        description: "declared error",
        content: {
          "application/json": {
            schema: convertSchema(converters, schema, registry, `${hint}_Error_${status}`),
          },
        },
      }
    }
  }

  const meta = r.meta
  const deprecated = !!meta.deprecated
  const sunset =
    typeof meta.deprecated === "object" && meta.deprecated?.sunset
      ? meta.deprecated.sunset
      : undefined
  return {
    ...(meta.name !== undefined && { operationId: meta.name }),
    ...(meta.summary !== undefined && { summary: meta.summary }),
    ...(meta.description !== undefined && { description: meta.description }),
    ...(meta.tags !== undefined && { tags: meta.tags }),
    ...(deprecated && { deprecated: true }),
    ...(parameters.length > 0 && { parameters }),
    ...(requestBody && { requestBody }),
    responses,
    ...(sunset && { "x-sunset": sunset }),
    ...(meta.version !== undefined && { "x-version": meta.version }),
  }
}

/** Whether a request without a body passes validation. */
function acceptsMissing(schema: unknown): boolean {
  try {
    const result = (schema as StandardSchemaV1)["~standard"].validate(undefined)
    if (!(result instanceof Promise)) return !result.issues?.length
    result.catch(() => {})
    return false
  } catch {
    return false
  }
}

function buildBodyExamples(
  examples: readonly RouteExample[] | undefined,
): Record<string, { value: unknown }> | undefined {
  if (!examples) return undefined
  const out: Record<string, { value: unknown }> = {}
  for (const ex of examples) {
    if (ex.input?.body !== undefined) out[ex.name] = { value: ex.input.body }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function buildResponseExamples(examples: readonly RouteExample[] | undefined): unknown | undefined {
  if (!examples) return undefined
  const ex = examples.find((e) => e.output?.body !== undefined)
  return ex?.output?.body
}
