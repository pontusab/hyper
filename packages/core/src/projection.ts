/**
 * Multi-protocol projection infrastructure.
 *
 * One route definition projects to many transports:
 *   HTTP              — always on (the route is HTTP-first).
 *   typed RPC client  — always on (shape is inferred from the route graph).
 *   MCP tool          — opt-in via `meta.mcp`.
 *   server action     — opt-in via `meta.action` or `.actionable()`.
 *   websocket/SSE     — opt-in via the handler return type.
 *
 * The functions in this file walk a route graph and produce serializable
 * manifests. The `app.invoke()` path is shared across protocols so
 * business logic runs exactly once.
 */

import type { Route, RouteMeta } from "./types.ts"

/** Minimal serializable schema descriptor — the full converter lives in @hyper/openapi. */
export interface SchemaDescriptor {
  readonly kind: "unknown" | "object" | "string" | "number" | "boolean" | "array"
  readonly properties?: Record<string, SchemaDescriptor>
  /** What goes over the wire. Missing when the schema can't describe itself. */
  readonly jsonSchema?: Record<string, unknown>
}

/** A raw route as projected into any manifest. */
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
  /** Success shapes declared via `.responses({ status: schema })`. */
  readonly responses?: Readonly<Record<string, SchemaDescriptor>>
  /** Thrown HTTP status codes declared via `.throws(status, schema)`. */
  readonly throws?: readonly number[]
  /** Named error codes declared via `.errors({ code: schema })`. */
  readonly errors?: readonly string[]
}

class UnknownSchemaDescriptor implements SchemaDescriptor {
  readonly kind = "unknown" as const
}

function descriptorOf(x: unknown): SchemaDescriptor | undefined {
  if (!x) return undefined
  return new UnknownSchemaDescriptor()
}

export function projectRoute(r: Route): ProjectedRoute {
  const meta = r.meta
  const params = descriptorOf(r.params)
  const query = descriptorOf(r.query)
  const body = descriptorOf(r.body)
  const deprecated = meta.deprecated ? true : undefined
  const throws = r.throws
    ? Object.keys(r.throws)
        .map((n) => Number(n))
        .filter((n) => Number.isFinite(n))
    : undefined
  const errors = r.errors ? Object.keys(r.errors) : undefined
  const responses = r.responses
    ? Object.fromEntries(Object.keys(r.responses).map((s) => [s, new UnknownSchemaDescriptor()]))
    : undefined
  const base: ProjectedRoute = {
    method: r.method,
    path: r.path,
    tags: meta.tags ?? [],
    ...(meta.name !== undefined && { name: meta.name }),
    ...(meta.mcp !== undefined && { mcp: meta.mcp }),
    ...(meta.action !== undefined && { action: Boolean(meta.action) }),
    ...(meta.internal !== undefined && { internal: meta.internal }),
    ...(deprecated !== undefined && { deprecated }),
    ...(meta.version !== undefined && { version: meta.version }),
    ...(params && { params }),
    ...(query && { query }),
    ...(body && { body }),
    ...(responses && { responses }),
    ...(throws && throws.length > 0 && { throws }),
    ...(errors && errors.length > 0 && { errors }),
  }
  return base
}

export function projectRoutes(routes: readonly Route[]): readonly ProjectedRoute[] {
  const out: ProjectedRoute[] = []
  for (let i = 0; i < routes.length; i++) {
    const r = routes[i]!
    if (!r.meta.internal) out.push(projectRoute(r))
  }
  return out
}

/** Supported OpenAPI specification versions. */
export type CoreOpenAPIVersion = "3.1.0" | "3.1.1" | "3.2.0"

const DEFAULT_JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema"

/** Minimal OpenAPI 3.1 / 3.2 manifest. @hyper/openapi adds full schema conversion. */
export interface OpenAPIManifest {
  readonly openapi: CoreOpenAPIVersion
  readonly jsonSchemaDialect?: string
  readonly info: { title: string; version: string; description?: string }
  readonly paths: Record<string, Record<string, OpenAPIOperation>>
}

interface OpenAPIOperation {
  readonly operationId?: string
  readonly summary?: string
  readonly description?: string
  readonly tags?: readonly string[]
  readonly deprecated?: boolean
  readonly parameters?: readonly OpenAPIParam[]
  readonly requestBody?: { readonly content: Record<string, unknown> }
  readonly responses: Record<string, { description: string }>
}

interface OpenAPIParam {
  readonly name: string
  readonly in: "path" | "query" | "header"
  readonly required: boolean
}

export interface OpenAPIManifestConfig {
  readonly title?: string
  readonly version?: string
  readonly description?: string
  /** OpenAPI specification version. Defaults to `"3.1.0"`. Supports `"3.1.0"`, `"3.1.1"`, and `"3.2.0"`. */
  readonly openapiVersion?: CoreOpenAPIVersion
  /** Explicit JSON Schema dialect URI (emitted automatically for OpenAPI 3.2.0). */
  readonly jsonSchemaDialect?: string
}

const CORE_PATH_PARAM = /:([A-Za-z0-9_]+)/g

function openApiPath(path: string): string {
  // Convert Bun `:param` to OpenAPI `{param}`
  return path.replace(CORE_PATH_PARAM, "{$1}")
}

export function toOpenAPI(
  routes: readonly Route[],
  cfg: OpenAPIManifestConfig = {},
): OpenAPIManifest {
  const openapiVersion: CoreOpenAPIVersion = cfg.openapiVersion ?? "3.1.0"
  const jsonSchemaDialect =
    cfg.jsonSchemaDialect ?? (openapiVersion === "3.2.0" ? DEFAULT_JSON_SCHEMA_DIALECT : undefined)
  const paths: Record<string, Record<string, OpenAPIOperation>> = {}
  for (const r of routes) {
    if (r.meta.internal) continue
    const p = openApiPath(r.path)
    const parameters: OpenAPIParam[] = []
    const seen = new Set<string>()
    for (const m of r.path.matchAll(CORE_PATH_PARAM)) {
      const name = m[1]!
      if (seen.has(name)) continue
      seen.add(name)
      parameters.push({ name, in: "path", required: true })
    }
    const operation: OpenAPIOperation = {
      ...(r.meta.name !== undefined && { operationId: r.meta.name }),
      ...(r.meta.summary !== undefined && { summary: r.meta.summary }),
      ...(r.meta.description !== undefined && { description: r.meta.description }),
      ...(r.meta.tags !== undefined && { tags: r.meta.tags }),
      ...(r.meta.deprecated && { deprecated: true }),
      ...(parameters.length > 0 && { parameters }),
      ...(r.body !== undefined && {
        requestBody: {
          content: { "application/json": { schema: { type: "object" } } },
        },
      }),
      responses: Object.fromEntries(
        Object.keys(r.responses ?? { 200: null }).map((s) => [s, { description: "success" }]),
      ),
    }
    if (!paths[p]) paths[p] = {}
    paths[p][r.method.toLowerCase()] = operation
  }
  return {
    openapi: openapiVersion,
    ...(jsonSchemaDialect !== undefined && { jsonSchemaDialect }),
    info: {
      title: cfg.title ?? "Hyper API",
      version: cfg.version ?? "0.0.0",
      ...(cfg.description !== undefined && { description: cfg.description }),
    },
    paths,
  }
}

/** MCP manifest (JSON-RPC shaped). @hyper/mcp produces the transport. */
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

/** Turns a validation schema into JSON Schema. The `openapi-*` components export these. */
export interface JsonSchemaConverter {
  readonly canHandle: (schema: unknown) => boolean
  readonly toJsonSchema: (schema: unknown, side?: "input" | "output") => Record<string, unknown>
}

/** Options for manifests that describe route inputs. */
export interface ManifestConfig {
  /**
   * For libraries whose schemas don't describe themselves, such as Valibot. Zod v4,
   * ArkType and Effect need none. Undescribed inputs are listed as plain objects.
   */
  readonly converters?: readonly JsonSchemaConverter[]
}

type JsonObject = Record<string, unknown>

interface JsonSchemaOptions {
  readonly target: string
  readonly libraryOptions?: Record<string, unknown>
}

/** Zod refuses the whole schema when one field, such as a date, has no JSON Schema form. */
const LIBRARY_OPTIONS = {
  unrepresentable: "any",
  override({ zodSchema, jsonSchema }: { zodSchema?: ZodLike; jsonSchema?: JsonObject }) {
    if (jsonSchema === undefined || zodSchema?._zod?.def?.type !== "date") return
    jsonSchema.type = "string"
    jsonSchema.format = "date-time"
  },
}

interface ZodLike {
  readonly _zod?: { readonly def?: { readonly type?: string } }
}

function describeSchema(
  schema: unknown,
  converters: readonly JsonSchemaConverter[],
  side: "input" | "output" = "input",
): JsonObject | undefined {
  for (const c of converters) if (c.canHandle(schema)) return c.toJsonSchema(schema, side)
  const std = (
    schema as {
      "~standard"?: {
        jsonSchema?: Record<typeof side, ((o: JsonSchemaOptions) => JsonObject) | undefined>
      }
    }
  )["~standard"]
  try {
    const { $schema: _dialect, ...out } =
      std?.jsonSchema?.[side]?.({ target: "draft-2020-12", libraryOptions: LIBRARY_OPTIONS }) ?? {}
    return Object.keys(out).length > 0 ? out : undefined
  } catch {
    // Some types have no JSON Schema form.
    return undefined
  }
}

function toolInputSchema(
  r: Route,
  converters: readonly JsonSchemaConverter[],
): MCPTool["inputSchema"] {
  const properties: JsonObject = {}
  const required: string[] = []
  const names = [...new Set([...r.path.matchAll(CORE_PATH_PARAM)].map((m) => m[1]!))]
  if (names.length > 0) {
    const described = r.params && describeSchema(r.params, converters)
    properties.params = described ?? {
      type: "object",
      properties: Object.fromEntries(names.map((n) => [n, { type: "string" }])),
      required: names,
    }
    required.push("params")
  } else if (r.params) {
    properties.params = describeSchema(r.params, converters) ?? { type: "object" }
  }
  if (r.query) {
    const query = describeSchema(r.query, converters) ?? { type: "object" }
    properties.query = query
    if (Array.isArray(query.required) && query.required.length > 0) required.push("query")
  }
  if (r.body) {
    properties.body = describeSchema(r.body, converters) ?? { type: "object" }
    required.push("body")
  }
  return { type: "object", properties, ...(required.length > 0 && { required }) }
}

export function toMCPManifest(routes: readonly Route[], cfg: ManifestConfig = {}): MCPManifest {
  const tools: MCPTool[] = []
  for (const r of routes) {
    if (r.meta.internal) continue
    if (!r.meta.mcp) continue
    const { description } = r.meta.mcp as { description: string }
    tools.push({
      name: r.meta.name ?? `${r.method.toLowerCase()}_${r.path.replace(/[^a-z0-9]+/gi, "_")}`,
      description,
      method: r.method,
      path: r.path,
      inputSchema: toolInputSchema(r, cfg.converters ?? []),
    })
  }
  return { version: "1.0", tools }
}

/** Typed-client manifest — the serializable contract @hyper/client consumes. */
export interface ClientManifest {
  readonly version: "1.0"
  readonly routes: readonly ProjectedRoute[]
}

export function toClientManifest(
  routes: readonly Route[],
  cfg: ManifestConfig = {},
): ClientManifest {
  const describe = (schema: unknown, side?: "output"): { jsonSchema?: JsonObject } => {
    const jsonSchema = describeSchema(schema, cfg.converters ?? [], side)
    return jsonSchema ? { jsonSchema } : {}
  }
  return {
    version: "1.0",
    routes: routes
      .filter((r) => !r.meta.internal)
      .map((r) => {
        const p = projectRoute(r)
        return {
          ...p,
          ...(p.params && { params: { ...p.params, ...describe(r.params) } }),
          ...(p.query && { query: { ...p.query, ...describe(r.query) } }),
          ...(p.body && { body: { ...p.body, ...describe(r.body) } }),
          ...(r.responses && {
            responses: Object.fromEntries(
              Object.entries(r.responses).map(([status, schema]) => [
                status,
                { kind: "unknown" as const, ...describe(schema, "output") },
              ]),
            ),
          }),
        }
      }),
  }
}
