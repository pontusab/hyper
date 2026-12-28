/**
 * Multi-protocol route projection: OpenAPI 3.1/3.2, MCP tool manifests, and typed client manifests.
 */

import { unwrapComposedSchemas } from "../routing/group-guard.ts"
import { type AppLike, type Route, type RouteMeta, resolveApp } from "../types.ts"

export type RouteSource = readonly Route[] | AppLike

/** Minimal serializable schema descriptor; `@hyper/openapi` adds richer schema conversion. */
export interface SchemaDescriptor {
  readonly kind: "unknown" | "object" | "string" | "number" | "boolean" | "array"
  readonly properties?: Record<string, SchemaDescriptor>
  readonly jsonSchema?: Record<string, unknown>
}

export interface ProjectedRoute {
  readonly method: string
  readonly path: string
  readonly name?: string
  readonly tags: readonly string[]
  readonly deprecated?: boolean
  readonly version?: string
  readonly mcp?: RouteMeta["mcp"]
  readonly action?: boolean
  readonly internal?: boolean
  readonly params?: SchemaDescriptor
  readonly query?: SchemaDescriptor
  readonly body?: SchemaDescriptor
  readonly headers?: SchemaDescriptor
  readonly responses?: Readonly<Record<string, SchemaDescriptor>>
  readonly throws?: readonly number[]
  readonly throwsSchemas?: Readonly<Record<string, SchemaDescriptor>>
  readonly errors?: readonly string[]
}

const UNKNOWN_DESC: SchemaDescriptor = { kind: "unknown" }

function resolveRoutes(source: RouteSource): readonly Route[] {
  return Array.isArray(source) ? source : resolveApp(source as AppLike).routeList
}

export function projectRoute(r: Route): ProjectedRoute {
  const m = r.meta
  const throws = r.throws
    ? Object.keys(r.throws)
        .map((n) => Number(n))
        .filter((n) => Number.isFinite(n))
    : undefined

  let responses: Record<string, SchemaDescriptor> | undefined
  if (r.responses) {
    responses = {}
    for (const s in r.responses) responses[s] = UNKNOWN_DESC
  }

  return {
    method: r.method,
    path: r.path,
    tags: m.tags ?? [],
    ...(m.name !== undefined && { name: m.name }),
    ...(m.mcp !== undefined && { mcp: m.mcp }),
    ...(m.action !== undefined && { action: Boolean(m.action) }),
    ...(m.internal !== undefined && { internal: m.internal }),
    ...(m.deprecated ? { deprecated: true } : {}),
    ...(m.version !== undefined && { version: m.version }),
    ...(r.params !== undefined && { params: UNKNOWN_DESC }),
    ...(r.query !== undefined && { query: UNKNOWN_DESC }),
    ...(r.body !== undefined && { body: UNKNOWN_DESC }),
    ...(r.headers !== undefined && { headers: UNKNOWN_DESC }),
    ...(responses !== undefined && { responses }),
    ...(throws !== undefined && throws.length > 0 && { throws }),
    ...(r.errors !== undefined && { errors: Object.keys(r.errors) }),
  }
}

export function projectRoutes(source: RouteSource): readonly ProjectedRoute[] {
  return resolveRoutes(source)
    .filter((r) => !r.meta.internal)
    .map(projectRoute)
}

export type CoreOpenAPIVersion = "3.1.0" | "3.1.1" | "3.2.0"

const DEFAULT_JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema"

export interface OpenAPIManifest {
  readonly openapi: CoreOpenAPIVersion
  readonly jsonSchemaDialect?: string
  readonly info: { readonly title: string; readonly version: string; readonly description?: string }
  readonly paths: Record<string, Record<string, OpenAPIOperation>>
}

export interface OpenAPIOperation {
  readonly operationId?: string
  readonly summary?: string
  readonly description?: string
  readonly tags?: readonly string[]
  readonly deprecated?: boolean
  readonly parameters?: readonly OpenAPIParam[]
  readonly requestBody?: { readonly content: Record<string, unknown> }
  readonly responses: Record<string, { readonly description: string }>
}

export interface OpenAPIParam {
  readonly name: string
  readonly in: "path" | "query" | "header"
  readonly required: boolean
}

export interface OpenAPIManifestConfig {
  readonly title?: string
  readonly version?: string
  readonly description?: string
  readonly openapiVersion?: CoreOpenAPIVersion
  readonly jsonSchemaDialect?: string
}

const CORE_PATH_PARAM = /:([A-Za-z0-9_]+)/g

function pathParamNames(path: string): string[] {
  const names: string[] = []
  for (const m of path.matchAll(CORE_PATH_PARAM)) {
    const n = m[1]!
    if (!names.includes(n)) names.push(n)
  }
  return names
}

/** Generate a minimal OpenAPI 3.1 / 3.2 manifest from an app, builder, or route array. */
export function toOpenAPI(source: RouteSource, cfg: OpenAPIManifestConfig = {}): OpenAPIManifest {
  const routes = resolveRoutes(source)
  const openapi: CoreOpenAPIVersion = cfg.openapiVersion ?? "3.1.0"
  const jsonSchemaDialect =
    cfg.jsonSchemaDialect ?? (openapi === "3.2.0" ? DEFAULT_JSON_SCHEMA_DIALECT : undefined)
  const paths: Record<string, Record<string, OpenAPIOperation>> = {}

  for (const r of routes) {
    if (r.meta.internal) continue
    const p = r.path.replace(CORE_PATH_PARAM, "{$1}")
    const names = pathParamNames(r.path)
    const responses: Record<string, { description: string }> = {}
    for (const s of Object.keys(r.responses ?? { 200: null })) {
      responses[s] = { description: Number(s) >= 400 ? "error" : "success" }
    }
    if (r.throws) {
      for (const s of Object.keys(r.throws)) {
        if (!responses[s]) responses[s] = { description: "error" }
      }
    }
    const m = r.meta
    const op: OpenAPIOperation = {
      responses,
      ...(m.name !== undefined && { operationId: m.name }),
      ...(m.summary !== undefined && { summary: m.summary }),
      ...(m.description !== undefined && { description: m.description }),
      ...(m.tags !== undefined && { tags: m.tags }),
      ...(m.deprecated ? { deprecated: true } : {}),
      ...(names.length > 0 && {
        parameters: names.map((name): OpenAPIParam => ({ name, in: "path", required: true })),
      }),
      ...(r.body !== undefined && {
        requestBody: { content: { "application/json": { schema: { type: "object" } } } },
      }),
    }
    ;(paths[p] ??= {})[r.method.toLowerCase()] = op
  }

  return {
    openapi,
    ...(jsonSchemaDialect !== undefined && { jsonSchemaDialect }),
    info: {
      title: cfg.title ?? "Hyper API",
      version: cfg.version ?? "0.0.0",
      ...(cfg.description !== undefined && { description: cfg.description }),
    },
    paths,
  }
}

export interface MCPManifest {
  readonly version: "1.0"
  readonly tools: readonly MCPTool[]
}

export interface MCPTool {
  readonly name: string
  readonly description: string
  readonly method: string
  readonly path: string
  readonly inputSchema: {
    readonly type: "object"
    readonly properties: Record<string, unknown>
    readonly required?: readonly string[]
  }
  readonly outputSchema?: Record<string, unknown>
  readonly throws?: readonly number[]
}

export interface JsonSchemaConverter {
  readonly canHandle: (schema: unknown) => boolean
  readonly toJsonSchema: (schema: unknown, side?: "input" | "output") => Record<string, unknown>
}

export interface ManifestConfig {
  readonly converters?: readonly JsonSchemaConverter[]
}

type JsonObject = Record<string, unknown>

const LIBRARY_OPTIONS = {
  unrepresentable: "any",
  override({
    zodSchema,
    jsonSchema,
  }: {
    zodSchema?: { readonly _zod?: { readonly def?: { readonly type?: string } } }
    jsonSchema?: JsonObject
  }) {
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

function describeSchema(
  schema: unknown,
  converters: readonly JsonSchemaConverter[],
  side: "input" | "output" = "input",
): JsonObject | undefined {
  for (const c of converters) if (c.canHandle(schema)) return c.toJsonSchema(schema, side)
  const fn = (
    schema as {
      "~standard"?: {
        jsonSchema?: Record<typeof side, ((o: Record<string, unknown>) => JsonObject) | undefined>
      }
    }
  )["~standard"]?.jsonSchema?.[side]
  if (!fn) return undefined
  try {
    const { $schema: _, ...out } = fn({ target: "draft-2020-12", libraryOptions: LIBRARY_OPTIONS })
    return Object.keys(out).length > 0 ? out : undefined
  } catch {
    return undefined
  }
}

function describeComposedSchema(
  schema: unknown,
  converters: readonly JsonSchemaConverter[],
  side: "input" | "output" = "input",
): JsonObject | undefined {
  const parts = unwrapComposedSchemas(schema as import("../schema/standard.ts").StandardSchemaV1)
  if (parts.length <= 1) return describeSchema(parts[0] ?? schema, converters, side)
  const described: JsonObject[] = []
  for (const part of parts) {
    const out = describeSchema(part, converters, side)
    if (out) described.push(out)
  }
  if (described.length === 0) return undefined
  if (described.length === 1) return described[0]
  if (
    described.every(
      (d) => d.type === "object" && typeof d.properties === "object" && d.properties !== null,
    )
  ) {
    const mergedProps: JsonObject = {}
    const reqSet = new Set<string>()
    for (const d of described) {
      Object.assign(mergedProps, d.properties as JsonObject)
      if (Array.isArray(d.required)) {
        for (const r of d.required) if (typeof r === "string") reqSet.add(r)
      }
    }
    return {
      type: "object",
      properties: mergedProps,
      ...(reqSet.size > 0 && { required: [...reqSet] }),
    }
  }
  return { allOf: described }
}

function toolInputSchema(
  r: Route,
  converters: readonly JsonSchemaConverter[],
): MCPTool["inputSchema"] {
  const properties: JsonObject = {}
  const required: string[] = []
  const names = pathParamNames(r.path)
  if (names.length > 0) {
    const props: JsonObject = {}
    for (const n of names) props[n] = { type: "string" }
    properties.params = (r.params && describeComposedSchema(r.params, converters)) ?? {
      type: "object",
      properties: props,
      required: names,
    }
    required.push("params")
  } else if (r.params) {
    properties.params = describeComposedSchema(r.params, converters) ?? { type: "object" }
  }
  if (r.query) {
    const q = (properties.query = describeComposedSchema(r.query, converters) ?? { type: "object" })
    if (Array.isArray(q.required) && q.required.length > 0) required.push("query")
  }
  if (r.body) {
    properties.body = describeComposedSchema(r.body, converters) ?? { type: "object" }
    required.push("body")
  }
  return { type: "object", properties, ...(required.length > 0 && { required }) }
}

function toolOutputSchema(
  r: Route,
  converters: readonly JsonSchemaConverter[],
): Record<string, unknown> | undefined {
  if (!r.responses) return undefined
  const okEntries = Object.entries(r.responses).filter(([s]) => s.startsWith("2"))
  if (okEntries.length !== 1) return undefined
  const described = describeComposedSchema(okEntries[0]![1], converters, "output")
  if (!described || described.type !== "object") return undefined
  return described
}

/** Generate an MCP tool manifest from an app, builder, or route array. */
export function toMCPManifest(source: RouteSource, cfg: ManifestConfig = {}): MCPManifest {
  const routes = resolveRoutes(source)
  const converters = cfg.converters ?? []
  const tools: MCPTool[] = []
  for (const r of routes) {
    if (r.meta.internal || !r.meta.mcp) continue
    const outputSchema = toolOutputSchema(r, converters)
    const throws = r.throws
      ? Object.keys(r.throws)
          .map((n) => Number(n))
          .filter((n) => Number.isFinite(n))
      : undefined
    tools.push({
      name: r.meta.name ?? `${r.method.toLowerCase()}_${r.path.replace(/[^a-z0-9]+/gi, "_")}`,
      description: r.meta.mcp.description,
      method: r.method,
      path: r.path,
      inputSchema: toolInputSchema(r, converters),
      ...(outputSchema !== undefined && { outputSchema }),
      ...(throws !== undefined && throws.length > 0 && { throws }),
    })
  }
  return { version: "1.0", tools }
}

export interface ClientManifest {
  readonly version: "1.0"
  readonly routes: readonly ProjectedRoute[]
}

/** Generate a typed RPC client manifest from an app, builder, or route array. */
export function toClientManifest(source: RouteSource, cfg: ManifestConfig = {}): ClientManifest {
  const routes = resolveRoutes(source)
  const converters = cfg.converters ?? []
  const withSchema = (schema: unknown, side?: "output"): SchemaDescriptor => {
    const jsonSchema = describeComposedSchema(schema, converters, side)
    return jsonSchema ? { kind: "unknown", jsonSchema } : UNKNOWN_DESC
  }
  return {
    version: "1.0",
    routes: routes
      .filter((r) => !r.meta.internal)
      .map((r): ProjectedRoute => {
        const base = projectRoute(r)
        let responses = base.responses
        if (r.responses) {
          const map: Record<string, SchemaDescriptor> = {}
          for (const [s, sc] of Object.entries(r.responses)) map[s] = withSchema(sc, "output")
          responses = map
        }
        let throwsSchemas: Record<string, SchemaDescriptor> | undefined
        if (r.throws) {
          const map: Record<string, SchemaDescriptor> = {}
          for (const [s, sc] of Object.entries(r.throws)) map[s] = withSchema(sc, "output")
          if (Object.keys(map).length > 0) throwsSchemas = map
        }
        return {
          ...base,
          ...(r.params !== undefined && { params: withSchema(r.params) }),
          ...(r.query !== undefined && { query: withSchema(r.query) }),
          ...(r.body !== undefined && { body: withSchema(r.body) }),
          ...(r.headers !== undefined && { headers: withSchema(r.headers) }),
          ...(responses !== undefined && { responses }),
          ...(throwsSchemas !== undefined && { throwsSchemas }),
        }
      }),
  }
}
