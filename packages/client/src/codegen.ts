/**
 * Codegen — consumes a `ClientManifest` (from @hyper/core) and emits a
 * pair of files:
 *
 *   client.js       — a runtime proxy wrapping fetchTransport
 *   client.d.ts     — a typed method for every route
 *
 * Inputs are typed from the route's schemas, and results from its `responses`. Without
 * those the result is `unknown`, since a handler's return type isn't in the manifest, and
 * callers name it, as in `api.users.get<User>(...)`.
 *
 * Live-watch integration (hyper dev) is added in the CLI; this module stays
 * a pure function so it can be called from tests and from build pipelines.
 */

import type { ClientManifest } from "@hyper/core"
import { type JsonSchema, schemaToTs } from "./schema-to-ts.ts"

type ManifestRoute = ClientManifest["routes"][number]

export interface CodegenOptions {
  readonly manifest: ClientManifest
  /** Default baseUrl embedded in the emitted file (overridable at runtime). */
  readonly baseUrl?: string
  /** Name for the generated root client (defaults to "api"). */
  readonly rootName?: string
  /**
   * Return `{ ok: true, data } | { ok: false, error }` instead of throwing on a
   * failed request. Off by default.
   */
  readonly resultTypes?: boolean
}

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/

const RESERVED_ROOT_NAMES: Readonly<Record<string, true>> = {
  await: true,
  break: true,
  build: true,
  case: true,
  catch: true,
  class: true,
  const: true,
  continue: true,
  debugger: true,
  default: true,
  delete: true,
  do: true,
  else: true,
  enum: true,
  export: true,
  extends: true,
  false: true,
  finally: true,
  for: true,
  function: true,
  if: true,
  implements: true,
  import: true,
  in: true,
  instanceof: true,
  interface: true,
  let: true,
  new: true,
  null: true,
  package: true,
  private: true,
  protected: true,
  public: true,
  return: true,
  static: true,
  super: true,
  switch: true,
  this: true,
  throw: true,
  true: true,
  try: true,
  typeof: true,
  var: true,
  void: true,
  while: true,
  with: true,
  yield: true,
}

function validateRootName(name: string): string {
  if (!IDENTIFIER_RE.test(name) || Object.hasOwn(RESERVED_ROOT_NAMES, name)) {
    throw new Error(
      `Invalid rootName ${JSON.stringify(name)}: must be a valid JS identifier and not a reserved word or "build".`,
    )
  }
  return name
}

export function generateClient(opts: CodegenOptions): {
  runtime: string
  declaration: string
} {
  const root = validateRootName(opts.rootName ?? "api")
  const resultTypes = opts.resultTypes ?? false
  const tree = buildTree(opts.manifest.routes)
  const dts = emitDts(tree, root, resultTypes)
  const js = emitRuntime(tree, root, opts.baseUrl, resultTypes)
  return { runtime: js, declaration: dts }
}

// Path-to-namespace tree

interface Leaf {
  readonly kind: "leaf"
  readonly route: ManifestRoute
}
interface Branch {
  readonly kind: "branch"
  readonly children: Map<string, Leaf | Branch>
}

type Node = Leaf | Branch

function buildTree(routes: readonly ManifestRoute[]): Branch {
  const root: Branch = { kind: "branch", children: new Map() }
  for (const route of routes) {
    const segments = route.name ? splitName(route.name) : []
    if (segments.length === 0) segments.push(defaultName(route.method, route.path))
    let cur = root
    for (const [i, seg] of segments.entries()) {
      const existing = cur.children.get(seg)
      if (i === segments.length - 1) {
        if (existing) throw nameTaken(route, segments, existing)
        cur.children.set(seg, { kind: "leaf", route })
      } else if (existing?.kind === "leaf") {
        throw nameTaken(route, segments, existing)
      } else {
        const next: Branch = existing ?? { kind: "branch", children: new Map() }
        cur.children.set(seg, next)
        cur = next
      }
    }
  }
  return root
}

function firstRoute(node: Node): ManifestRoute {
  return node.kind === "leaf" ? node.route : firstRoute([...node.children.values()][0]!)
}

function nameTaken(route: ManifestRoute, segments: readonly string[], existing: Node): Error {
  const other = firstRoute(existing)
  return new Error(
    `Two routes need the client name "${segments.join(".")}": ` +
      `${other.method} ${other.path} and ${route.method} ${route.path}. ` +
      `Set a different \`meta.name\` on one of them. A name can't also be the start of ` +
      "another, like `users` and `users.list`.",
  )
}

function splitName(name: string): string[] {
  return name
    .replace(/[^A-Za-z0-9._]+/g, "_")
    .split(/[._]/)
    .filter((s) => s.length > 0)
}

/** `GET /users/:id` becomes `getUsersById`. One flat key, so it can't sit inside another name. */
function defaultName(method: string, path: string): string {
  const words = path
    .replace(/:([A-Za-z0-9_]+)/g, "/by/$1/")
    .replace(/\*/g, "/wildcard/")
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w.length > 0)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
  return method.toLowerCase() + (words.join("") || "Root")
}

// Emitters

function emitRuntime(
  root: Branch,
  rootName: string,
  baseUrl: string | undefined,
  resultTypes: boolean,
): string {
  const call = resultTypes
    ? `async (input = {}) => {
    try {
      return { ok: true, data: await client.call(toCall(method, path, input)) }
    } catch (e) {
      const rec = e !== null && typeof e === "object" ? e : {}
      const status = typeof rec.status === "number" ? rec.status : 0
      const known = status > 0
      const error = {
        status,
        code: known && typeof rec.code === "string" ? rec.code : "network_error",
        message: typeof rec.message === "string" ? rec.message : String(e),
        ...(rec.why !== undefined && { why: rec.why }),
        ...(rec.fix !== undefined && { fix: rec.fix }),
        ...(rec.details !== undefined && { details: rec.details }),
      }
      for (const [k, v] of Object.entries(rec)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue
        if (!Object.hasOwn(error, k)) error[k] = v
      }
      return { ok: false, error }
    }
  }`
    : "(input = {}) => client.call(toCall(method, path, input))"
  return `/* eslint-disable */
/* Generated by @hyper/client/codegen. Do not edit. */
import { createClient, fetchTransport } from "@hyper/client"

const toCall = (method, path, input) => ({
  method,
  path,
  ...(input?.params !== undefined && { params: input.params }),
  ...(input?.query !== undefined && { query: input.query }),
  ...(input?.body !== undefined && { body: input.body }),
  ...(input?.headers !== undefined && { headers: input.headers }),
  ...(input?.signal !== undefined && { signal: input.signal }),
  ...(input?.maxEventBytes !== undefined && { maxEventBytes: input.maxEventBytes }),
})

export function build(opts = {}) {
  const transport = opts.transport ?? fetchTransport({ baseUrl: opts.baseUrl ?? ${JSON.stringify(baseUrl ?? "")}, headers: opts.headers })
  const client = createClient(transport)
  const leaf = (method, path) => Object.assign(${call}, { method, path })
  return ${runtimeLiteral(root)}
}

export const ${rootName} = build()
`
}

function runtimeLiteral(node: Node): string {
  if (node.kind === "leaf")
    return `leaf(${JSON.stringify(node.route.method)}, ${JSON.stringify(node.route.path)})`
  const entries: string[] = []
  for (const [k, child] of node.children) {
    entries.push(`  ${safeKey(k)}: ${runtimeLiteral(child)}`)
  }
  return `{\n${entries.join(",\n")}\n}`
}

function emitDts(root: Branch, rootName: string, resultTypes: boolean): string {
  const result = resultTypes
    ? `
/** Any request can also fail in ways the route doesn't declare. Status 0 means no response. */
export interface RpcError<Status extends number, Code extends string> {
  readonly status: Status | (number & {})
  readonly code: Code | (string & {})
  readonly message: string
  readonly why?: string
  readonly fix?: string
  readonly details?: unknown
}
export type Result<T, Status extends number = never, Code extends string = never> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: RpcError<Status, Code> }
`
    : ""
  return `/* Generated by @hyper/client/codegen. Do not edit. */
import type { FetchTransportConfig, ${resultTypes ? "HttpErrorStatus, " : ""}Transport } from "@hyper/client"

export interface RequestOptions {
  headers?: Record<string, string>
  signal?: AbortSignal
}
${result}
/**
 * Routes without declared \`responses\` return \`unknown\` until you name the type:
 * \`api.users.get<User>(...)\`.
 */
export interface Client ${dtsLiteral(root, 0, resultTypes)}

export const ${rootName}: Client
export function build(opts?: {
  baseUrl?: string
  headers?: FetchTransportConfig["headers"]
  transport?: Transport
}): Client
`
}

function dtsLiteral(node: Node, indent: number, resultTypes: boolean): string {
  const pad = "  ".repeat(indent + 1)
  if (node.kind === "leaf") return leafType(node.route, resultTypes, pad)
  const entries: string[] = []
  for (const [k, child] of node.children) {
    entries.push(`${pad}${safeKey(k)}: ${dtsLiteral(child, indent + 1, resultTypes)}`)
  }
  return `{\n${entries.join("\n")}\n${"  ".repeat(indent)}}`
}

function leafType(route: ManifestRoute, resultTypes: boolean, pad: string): string {
  const { type, optional, hasTypedHeaders } = inputType(route)
  const union = (values: readonly unknown[]): string =>
    values.length > 0 ? values.map((v) => JSON.stringify(v)).join(" | ") : "never"
  let output = "T"
  if (resultTypes) {
    const errorSchemas: Array<readonly [number, string]> = []
    const coveredStatuses = new Set<number>()
    const addErrSchema = (
      statusStr: string,
      desc: { readonly jsonSchema?: Record<string, unknown> },
    ): void => {
      const statusNum = Number(statusStr)
      if (!Number.isFinite(statusNum) || statusNum < 400 || coveredStatuses.has(statusNum)) return
      if (!desc.jsonSchema) return
      coveredStatuses.add(statusNum)
      errorSchemas.push([statusNum, schemaToTs(desc.jsonSchema)])
    }
    for (const [s, d] of Object.entries(route.throwsSchemas ?? {})) addErrSchema(s, d)
    for (const [s, d] of Object.entries(route.responses ?? {})) addErrSchema(s, d)
    if (errorSchemas.length > 0) {
      const remainingThrows = (route.throws ?? []).filter((s) => !coveredStatuses.has(s))
      const excluded = [...coveredStatuses].join(" | ")
      const branches = errorSchemas.map(
        ([status, ts]) =>
          `{ readonly ok: false; readonly error: (${ts}) & { readonly status: ${status} } }`,
      )
      const fallback = `{ readonly ok: false; readonly error: Omit<RpcError<${union(remainingThrows)}, ${union(route.errors ?? [])}>, "status"> & { readonly status: Exclude<HttpErrorStatus, ${excluded}> } }`
      output = `{ readonly ok: true; readonly data: T } | ${branches.join(" | ")} | ${fallback}`
    } else {
      output = `Result<T, ${union(route.throws ?? [])}, ${union(route.errors ?? [])}>`
    }
  }
  const reqOpts = hasTypedHeaders ? 'Omit<RequestOptions, "headers">' : "RequestOptions"
  return `{
${pad}<T = ${outputType(route)}>(input${optional ? "?" : ""}: ${type} & ${reqOpts}): Promise<${output}>
${pad}readonly method: ${JSON.stringify(route.method)}
${pad}readonly path: ${JSON.stringify(route.path)}
${pad.slice(2)}}`
}

function outputType(route: ManifestRoute): string {
  const types = Object.entries(route.responses ?? {})
    .filter(([status]) => status.startsWith("2"))
    .map(([, r]) => (r.jsonSchema ? schemaToTs(r.jsonSchema) : "unknown"))
  return types.length === 0 || types.includes("unknown")
    ? "unknown"
    : [...new Set(types)].join(" | ")
}

function inputType(route: ManifestRoute): {
  type: string
  optional: boolean
  hasTypedHeaders: boolean
} {
  const fields: string[] = []
  let optional = true
  let hasTypedHeaders = false
  const paramsSchema = route.params?.jsonSchema as JsonSchema | undefined
  const names = new Set([...route.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]!))
  const hasWildcard = route.path.includes("*")
  if (paramsSchema) {
    optional = false
    fields.push(`params: ${schemaToTs(paramsSchema)}`)
  } else if (names.size > 0 || hasWildcard) {
    optional = false
    const paramParts = [...names].map((n) => `${n}: string | number`)
    if (hasWildcard) paramParts.push('"*": string')
    fields.push(`params: { ${paramParts.join("; ")} }`)
  }
  const query = route.query?.jsonSchema as JsonSchema | undefined
  if (query && Array.isArray(query.required) && query.required.length > 0) {
    optional = false
    fields.push(`query: ${schemaToTs(query)}`)
  } else {
    fields.push(`query?: ${query ? schemaToTs(query) : "Record<string, unknown>"}`)
  }
  const headers = route.headers?.jsonSchema as JsonSchema | undefined
  if (headers) {
    hasTypedHeaders = true
    if (Array.isArray(headers.required) && headers.required.length > 0) {
      optional = false
      fields.push(`headers: ${schemaToTs(headers)}`)
    } else {
      fields.push(`headers?: ${schemaToTs(headers)}`)
    }
  }
  if (route.body) {
    optional = false
    const body = route.body.jsonSchema as JsonSchema | undefined
    fields.push(`body: ${body ? schemaToTs(body) : "unknown"}`)
  } else if (route.method !== "GET" && route.method !== "HEAD") {
    fields.push("body?: unknown")
  }
  return { type: `{ ${fields.join("; ")} }`, optional, hasTypedHeaders }
}

function safeKey(k: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k)
}
