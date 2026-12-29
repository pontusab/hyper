/**
 * Convert a Hyper app's route list into an OpenAPI 3.1 / 3.2 document,
 * threading schemas through registered `SchemaConverter`s and built-in
 * Standard JSON Schema v1 (`~standard.jsonSchema`).
 *
 * Hoists embedded `$defs` / `definitions` and recursive root self-references
 * (`"$ref": "#"`) into `components.schemas` with collision-free naming so every
 * JSON Pointer resolves validly against the OpenAPI document root.
 */

import {
  AUTH_MIDDLEWARE_TAGS,
  ERROR_FORMAT_SYMBOL,
  type HyperApp,
  type Route,
  type RouteExample,
  type StandardSchemaV1,
  unwrapComposedSchemas,
} from "@hyper/core"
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

export type OpenAPISecurityScheme =
  | {
      readonly type: "http"
      readonly scheme: string
      readonly bearerFormat?: string
      readonly description?: string
    }
  | {
      readonly type: "apiKey"
      readonly name: string
      readonly in: "query" | "header" | "cookie"
      readonly description?: string
    }
  | {
      readonly type: "oauth2"
      readonly flows: Readonly<Record<string, unknown>>
      readonly description?: string
    }
  | {
      readonly type: "openIdConnect"
      readonly openIdConnectUrl: string
      readonly description?: string
    }

export type OpenAPISecurityRequirement = Readonly<Record<string, readonly string[]>>

export interface OpenAPITag {
  readonly name: string
  readonly description?: string
}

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
  /** Top-level tag metadata. */
  readonly tags?: readonly OpenAPITag[]
  /** Additional or overriding `components.securitySchemes` definitions. */
  readonly securitySchemes?: Readonly<Record<string, OpenAPISecurityScheme>>
  /** Global default security requirements applied to operations unless overridden. */
  readonly security?: readonly OpenAPISecurityRequirement[]
  /**
   * Automatically emit default error responses (`400` for validated inputs, `401` for
   * auth-tagged routes, `403` for CSRF-protected mutations) referencing a hoisted
   * `HyperError` or RFC 9457 `ProblemDetails` component schema.
   * Defaults to `true` when the app uses `formatError: problemJson()`, otherwise `false`.
   */
  readonly includeDefaultErrors?: boolean
}

export interface OpenAPIDoc {
  readonly openapi: OpenAPIVersion
  readonly jsonSchemaDialect?: string
  readonly info: { title: string; version: string; description?: string }
  readonly servers?: readonly { url: string; description?: string }[]
  readonly tags?: readonly OpenAPITag[]
  readonly security?: readonly OpenAPISecurityRequirement[]
  readonly paths: Record<string, Record<string, OpenAPIOperation>>
  readonly components?: {
    readonly schemas?: Record<string, JsonSchema>
    readonly securitySchemes?: Record<string, OpenAPISecurityScheme>
  }
}

export interface OpenAPIMediaType {
  readonly schema?: JsonSchema
  readonly example?: unknown
  readonly examples?: Record<string, { readonly value: unknown }>
}

export interface OpenAPIResponse {
  readonly description: string
  content?: Record<string, OpenAPIMediaType>
}

export interface OpenAPIOperation {
  readonly operationId?: string
  readonly summary?: string
  readonly description?: string
  readonly tags?: readonly string[]
  readonly deprecated?: boolean
  readonly security?: readonly OpenAPISecurityRequirement[]
  readonly parameters?: readonly OpenAPIParam[]
  readonly requestBody?: {
    readonly required?: boolean
    readonly content: Record<string, { schema: JsonSchema; examples?: Record<string, unknown> }>
  }
  readonly responses: Record<string, OpenAPIResponse>
  readonly "x-sunset"?: string
  readonly "x-version"?: string
}

export interface OpenAPIParam {
  readonly name: string
  readonly in: "path" | "query" | "header"
  readonly required: boolean
  readonly schema?: JsonSchema
}

interface ComponentRegistry {
  readonly schemas: Record<string, JsonSchema>
  readonly digests: Map<string, string>
  readonly securitySchemes: Record<string, OpenAPISecurityScheme>
}

const STATUS_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "200": "success",
  "201": "Created",
  "202": "Accepted",
  "204": "No Content",
  "301": "Moved Permanently",
  "302": "Found",
  "304": "Not Modified",
  "307": "Temporary Redirect",
  "308": "Permanent Redirect",
  "400": "Bad Request",
  "401": "Unauthorized",
  "402": "Payment Required",
  "403": "Forbidden",
  "404": "Not Found",
  "405": "Method Not Allowed",
  "406": "Not Acceptable",
  "408": "Request Timeout",
  "409": "Conflict",
  "410": "Gone",
  "413": "Payload Too Large",
  "415": "Unsupported Media Type",
  "422": "Unprocessable Content",
  "429": "Too Many Requests",
  "500": "Internal Server Error",
  "501": "Not Implemented",
  "502": "Bad Gateway",
  "503": "Service Unavailable",
  "504": "Gateway Timeout",
}

const MUTATING_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const

const PROBLEM_DETAILS_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    type: { type: "string", format: "uri-reference" },
    title: { type: "string" },
    status: { type: "integer" },
    detail: { type: "string" },
    instance: { type: "string" },
    code: { type: "string" },
    fix: { type: "string" },
    details: {},
  },
  required: ["type", "title", "status"],
}

const HYPER_ERROR_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        why: { type: "string" },
        fix: { type: "string" },
        details: {},
      },
      required: ["code", "message"],
    },
  },
  required: ["error"],
}

function statusDescription(status: string): string {
  if (Object.hasOwn(STATUS_DESCRIPTIONS, status)) return STATUS_DESCRIPTIONS[status]!
  const n = Number(status)
  if (n >= 400) return "Error"
  return "success"
}

function isProblemJsonApp(app: HyperApp): boolean {
  const fmt = app.config.formatError as unknown as Record<symbol, unknown> | undefined
  return fmt !== undefined && fmt[ERROR_FORMAT_SYMBOL] === "application/problem+json"
}

export function generate(app: HyperApp, cfg: GenerateConfig = {}): OpenAPIDoc {
  const converters = cfg.converters ?? []
  const openapiVersion: OpenAPIVersion = cfg.openapiVersion ?? "3.1.0"
  const dialect =
    cfg.jsonSchemaDialect ?? (openapiVersion === "3.2.0" ? DEFAULT_JSON_SCHEMA_DIALECT : undefined)
  const isProblem = isProblemJsonApp(app)
  const includeDefaultErrors = cfg.includeDefaultErrors ?? isProblem
  const errorMediaType = isProblem ? "application/problem+json" : "application/json"
  const registry: ComponentRegistry = {
    schemas: {},
    digests: new Map(),
    securitySchemes: {},
  }
  const paths: Record<string, Record<string, OpenAPIOperation>> = {}

  const defaultValidationStatus = app.config.validationErrorStatus ?? 400
  for (const r of app.routeList) {
    if (r.meta.internal) continue
    const { path: p, wildcards } = toOpenApiPath(r.path)
    const operation = buildOperation(
      r,
      wildcards,
      converters,
      registry,
      isProblem,
      errorMediaType,
      includeDefaultErrors,
      defaultValidationStatus,
    )
    if (!paths[p]) paths[p] = {}
    paths[p][r.method.toLowerCase()] = operation
  }

  // Merge user-configured securitySchemes on top of auto-detected schemes.
  if (cfg.securitySchemes) {
    Object.assign(registry.securitySchemes, cfg.securitySchemes)
  }

  const hasSchemas = Object.keys(registry.schemas).length > 0
  const hasSecuritySchemes = Object.keys(registry.securitySchemes).length > 0
  const hasComponents = hasSchemas || hasSecuritySchemes

  return {
    openapi: openapiVersion,
    ...(dialect !== undefined && { jsonSchemaDialect: dialect }),
    info: {
      title: cfg.title ?? "Hyper API",
      version: cfg.version ?? "0.0.0",
      ...(cfg.description !== undefined && { description: cfg.description }),
    },
    ...(cfg.servers && { servers: cfg.servers }),
    ...(cfg.tags && cfg.tags.length > 0 && { tags: cfg.tags }),
    ...(cfg.security && cfg.security.length > 0 && { security: cfg.security }),
    paths,
    ...(hasComponents && {
      components: {
        ...(hasSchemas && { schemas: registry.schemas }),
        ...(hasSecuritySchemes && { securitySchemes: registry.securitySchemes }),
      },
    }),
  }
}

function toOpenApiPath(path: string): {
  readonly path: string
  readonly wildcards: readonly string[]
} {
  const wildcards: string[] = []
  let idx = 0
  const withWildcards = path.replace(/\*/g, () => {
    idx++
    const name = idx === 1 ? "wildcard" : `wildcard${idx}`
    wildcards.push(name)
    return `{${name}}`
  })
  return { path: withWildcards.replace(PATH_PARAM, "{$1}"), wildcards }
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

function convertSingleSchema(
  converters: readonly SchemaConverter[],
  schema: unknown,
  registry: ComponentRegistry,
  hintName: string,
  side?: "output",
): JsonSchema {
  let raw: JsonSchema
  try {
    raw = firstConverter(converters, schema).toJsonSchema(schema, side)
  } catch {
    raw = { type: "object" }
  }
  return hoistSchema(raw, registry, hintName)
}

function convertSchema(
  converters: readonly SchemaConverter[],
  schema: unknown,
  registry: ComponentRegistry,
  hintName: string,
  side?: "output",
): JsonSchema {
  const parts = unwrapComposedSchemas(schema as StandardSchemaV1)
  if (parts.length <= 1) {
    return convertSingleSchema(converters, parts[0] ?? schema, registry, hintName, side)
  }
  const converted = parts.map((p, idx) =>
    convertSingleSchema(converters, p, registry, `${hintName}_${idx + 1}`, side),
  )
  if (converted.every((c) => isPlainRecord(c.properties))) {
    const mergedProps: Record<string, unknown> = {}
    const reqSet = new Set<string>()
    for (const c of converted) {
      Object.assign(mergedProps, c.properties as Record<string, unknown>)
      if (Array.isArray(c.required)) {
        for (const r of c.required) if (typeof r === "string") reqSet.add(r)
      }
    }
    return {
      type: "object",
      properties: mergedProps,
      ...(reqSet.size > 0 && { required: [...reqSet] }),
    }
  }
  return { allOf: converted }
}

function resolveObjectSchema(
  js: JsonSchema,
  registry: ComponentRegistry,
  seen: ReadonlySet<string> = new Set(),
): { properties: Record<string, JsonSchema>; required: ReadonlySet<string> } | undefined {
  const target: JsonSchema = js
  if (typeof target.$ref === "string" && target.$ref.startsWith("#/components/schemas/")) {
    const key = target.$ref.slice("#/components/schemas/".length)
    if (seen.has(key)) return undefined
    const resolved = registry.schemas[key]
    if (resolved) {
      const nextSeen = new Set(seen)
      nextSeen.add(key)
      return resolveObjectSchema(resolved, registry, nextSeen)
    }
  }
  if (Array.isArray(target.allOf)) {
    const properties: Record<string, JsonSchema> = {}
    const required = new Set<string>()
    let found = false
    for (const sub of target.allOf) {
      if (!isPlainRecord(sub)) continue
      const part = resolveObjectSchema(sub, registry, seen)
      if (!part) continue
      found = true
      Object.assign(properties, part.properties)
      for (const r of part.required) required.add(r)
    }
    return found ? { properties, required } : undefined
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

function hasBinarySchema(
  value: unknown,
  registry: ComponentRegistry,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  if (Array.isArray(value)) return value.some((item) => hasBinarySchema(item, registry, seen))
  if (!isPlainRecord(value)) return false
  if (
    (value.type === "string" && value.format === "binary") ||
    value.contentEncoding === "binary"
  ) {
    return true
  }
  if (typeof value.$ref === "string" && value.$ref.startsWith("#/components/schemas/")) {
    const key = value.$ref.slice("#/components/schemas/".length)
    if (seen.has(key)) return false
    const resolved = registry.schemas[key]
    if (!resolved) return false
    const nextSeen = new Set(seen)
    nextSeen.add(key)
    return hasBinarySchema(resolved, registry, nextSeen)
  }
  if (isPlainRecord(value.properties)) {
    for (const prop of Object.values(value.properties)) {
      if (hasBinarySchema(prop, registry, seen)) return true
    }
  }
  for (const key of [
    "items",
    "prefixItems",
    "anyOf",
    "oneOf",
    "allOf",
    "additionalProperties",
  ] as const) {
    if (key in value && hasBinarySchema(value[key], registry, seen)) return true
  }
  return false
}

function isEmptyBodySchema(js: JsonSchema): boolean {
  const keys = Object.keys(js)
  return keys.length === 0 || (keys.length === 1 && js.type === "null")
}

function ensureDefaultErrorRef(registry: ComponentRegistry, isProblem: boolean): JsonSchema {
  const name = isProblem ? "ProblemDetails" : "HyperError"
  if (!(name in registry.schemas)) {
    registry.schemas[name] = isProblem ? PROBLEM_DETAILS_SCHEMA : HYPER_ERROR_SCHEMA
  }
  return { $ref: `#/components/schemas/${name}` }
}

function detectOperationSecurity(
  r: Route,
  registry: ComponentRegistry,
): readonly OpenAPISecurityRequirement[] | undefined {
  const meta = r.meta as {
    readonly auth?: unknown
    readonly security?: readonly OpenAPISecurityRequirement[]
  }
  if (meta.security !== undefined) return meta.security
  if (meta.auth === false) return []

  const tags = r.middlewareTags ?? []
  const reqs: OpenAPISecurityRequirement[] = []
  const seen = new Set<string>()
  const addScheme = (name: string, scheme: OpenAPISecurityScheme): void => {
    if (seen.has(name)) return
    seen.add(name)
    if (!(name in registry.securitySchemes)) registry.securitySchemes[name] = scheme
    reqs.push({ [name]: [] })
  }

  for (const tag of tags) {
    if (tag === "@hyper/auth-jwt") {
      addScheme("bearerAuth", { type: "http", scheme: "bearer", bearerFormat: "JWT" })
    } else if (tag === "@hyper/api-key") {
      addScheme("apiKeyAuth", { type: "apiKey", in: "header", name: "x-api-key" })
    } else if (tag === "@hyper/basic-auth") {
      addScheme("basicAuth", { type: "http", scheme: "basic" })
    } else if (tag === "@hyper/auth" || tag === "@hyper/session") {
      addScheme("sessionCookie", { type: "apiKey", in: "cookie", name: "sid" })
    }
  }

  return reqs.length > 0 ? reqs : undefined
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
  wildcards: readonly string[],
  converters: readonly SchemaConverter[],
  registry: ComponentRegistry,
  isProblem: boolean,
  errorMediaType: string,
  includeDefaultErrors: boolean,
  defaultValidationStatus: number,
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
  for (const wc of wildcards) {
    if (seenPathParams.has(wc)) continue
    seenPathParams.add(wc)
    parameters.push({
      name: wc,
      in: "path",
      required: true,
      schema: paramProps?.["*"] ?? { type: "string" },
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
    const explicitCt = (r.meta as { readonly contentType?: unknown }).contentType
    const mediaType =
      typeof explicitCt === "string" && explicitCt.length > 0
        ? explicitCt
        : hasBinarySchema(schema, registry)
          ? "multipart/form-data"
          : "application/json"
    requestBody = {
      ...(!acceptsMissing(r.body) && { required: true }),
      content: {
        [mediaType]: {
          schema,
          ...(examples && { examples }),
        },
      },
    }
  }

  const responses: Record<string, OpenAPIResponse> = {}
  const declared = Object.entries(r.responses ?? {})
  for (const [status, schema] of declared) {
    const converted = convertSchema(
      converters,
      schema,
      registry,
      `${hint}_Response_${status}`,
      "output",
    )
    const omitContent = (status === "204" || status === "304") && isEmptyBodySchema(converted)
    const mediaType = Number(status) >= 400 ? errorMediaType : "application/json"
    responses[status] = {
      description: statusDescription(status),
      ...(!omitContent && {
        content: {
          [mediaType]: {
            schema: converted,
          },
        },
      }),
    }
  }
  if (declared.length === 0) responses["200"] = { description: "success" }

  if (r.throws) {
    for (const [status, schema] of Object.entries(r.throws)) {
      const converted = convertSchema(
        converters,
        schema,
        registry,
        `${hint}_Error_${status}`,
        "output",
      )
      const existing = responses[status]
      if (existing) {
        const existingMedia =
          existing.content?.[errorMediaType] ?? existing.content?.["application/json"]
        const mergedSchema: JsonSchema = existingMedia?.schema
          ? { anyOf: [existingMedia.schema, converted] }
          : converted
        existing.content = {
          ...(existing.content ?? {}),
          [errorMediaType]: {
            ...(existingMedia ?? {}),
            schema: mergedSchema,
          },
        }
      } else {
        responses[status] = {
          description: statusDescription(status),
          content: {
            [errorMediaType]: {
              schema: converted,
            },
          },
        }
      }
    }
  }

  if (includeDefaultErrors) {
    const tags = r.middlewareTags ?? []
    const hasValidation =
      r.params !== undefined ||
      r.query !== undefined ||
      r.body !== undefined ||
      r.headers !== undefined
    const hasAuth =
      (r.meta as { readonly auth?: unknown }).auth !== false &&
      ((r.meta as { readonly auth?: unknown }).auth === true ||
        tags.some((t) => (AUTH_MIDDLEWARE_TAGS as readonly string[]).includes(t)))
    const hasCsrf =
      tags.includes("@hyper/session:csrf") &&
      (MUTATING_METHODS as readonly string[]).includes(r.method)

    const addDefaultErr = (status: string): void => {
      if (responses[status]) return
      responses[status] = {
        description: statusDescription(status),
        content: {
          [errorMediaType]: {
            schema: ensureDefaultErrorRef(registry, isProblem),
          },
        },
      }
    }
    if (hasValidation) {
      addDefaultErr(String(r.meta.validationErrorStatus ?? defaultValidationStatus))
    }
    if (hasAuth) addDefaultErr("401")
    if (hasCsrf) addDefaultErr("403")
  }

  applyResponseExamples(
    responses,
    r.meta.examples as readonly RouteExample[] | undefined,
    errorMediaType,
  )

  const security = detectOperationSecurity(r, registry)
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
    ...(security !== undefined && { security }),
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

function applyResponseExamples(
  responses: Record<string, OpenAPIResponse>,
  examples: readonly RouteExample[] | undefined,
  errorMediaType: string,
): void {
  if (!examples || examples.length === 0) return
  const firstStatus = Object.keys(responses)[0]
  const grouped = new Map<string, Array<{ readonly name: string; readonly value: unknown }>>()

  for (const ex of examples) {
    if (ex.output?.body === undefined) continue
    const targetStatus = ex.output.status !== undefined ? String(ex.output.status) : firstStatus
    if (!targetStatus || !responses[targetStatus]) continue
    const list = grouped.get(targetStatus) ?? []
    list.push({ name: ex.name, value: ex.output.body })
    grouped.set(targetStatus, list)
  }

  for (const [status, list] of grouped) {
    const resp = responses[status]!
    const mediaType = Number(status) >= 400 ? errorMediaType : "application/json"
    const existing = resp.content?.[mediaType] ?? resp.content?.["application/json"]
    if (list.length === 1) {
      resp.content = {
        ...(resp.content ?? {}),
        [mediaType]: {
          ...(existing ?? {}),
          example: list[0]!.value,
        },
      }
    } else {
      const exMap: Record<string, { readonly value: unknown }> = {}
      for (const item of list) exMap[item.name] = { value: item.value }
      resp.content = {
        ...(resp.content ?? {}),
        [mediaType]: {
          ...(existing ?? {}),
          examples: exMap,
        },
      }
    }
  }
}
