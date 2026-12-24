/**
 * Multi-protocol route projection: OpenAPI 3.1/3.2, MCP tool manifests, and typed client manifests.
 */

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
  readonly responses?: Readonly<Record<string, SchemaDescriptor>>
  readonly throws?: readonly number[]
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
      responses[s] = { description: "success" }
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
    if (jsonSchema !== undefined && zodSchema?._zod?.def?.type === "date") {
      jsonSchema.type = "string"
      jsonSchema.format = "date-time"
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
    properties.params = (r.params && describeSchema(r.params, converters)) ?? {
      type: "object",
      properties: props,
      required: names,
    }
    required.push("params")
  } else if (r.params) {
    properties.params = describeSchema(r.params, converters) ?? { type: "object" }
  }
  if (r.query) {
    const q = (properties.query = describeSchema(r.query, converters) ?? { type: "object" })
    if (Array.isArray(q.required) && q.required.length > 0) required.push("query")
  }
  if (r.body) {
    properties.body = describeSchema(r.body, converters) ?? { type: "object" }
    required.push("body")
  }
  return { type: "object", properties, ...(required.length > 0 && { required }) }
}

/** Generate an MCP tool manifest from an app, builder, or route array. */
export function toMCPManifest(source: RouteSource, cfg: ManifestConfig = {}): MCPManifest {
  const routes = resolveRoutes(source)
  const converters = cfg.converters ?? []
  const tools: MCPTool[] = []
  for (const r of routes) {
    if (r.meta.internal || !r.meta.mcp) continue
    tools.push({
      name: r.meta.name ?? `${r.method.toLowerCase()}_${r.path.replace(/[^a-z0-9]+/gi, "_")}`,
      description: r.meta.mcp.description,
      method: r.method,
      path: r.path,
      inputSchema: toolInputSchema(r, converters),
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
    const jsonSchema = describeSchema(schema, converters, side)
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
        return {
          ...base,
          ...(r.params !== undefined && { params: withSchema(r.params) }),
          ...(r.query !== undefined && { query: withSchema(r.query) }),
          ...(r.body !== undefined && { body: withSchema(r.body) }),
          ...(responses !== undefined && { responses }),
        }
      }),
  }
}
