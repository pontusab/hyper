/**
 * `resource()` — generate a standard CRUD route bundle (`list`, `get`, `create`, `update`, `remove`).
 */

import type { CookieMapLike } from "../platform/types.ts"
import type { AppContext, HandlerReturn, HttpMethod } from "../types.ts"
import { joinPaths, normalizePrefix } from "./paths.ts"
import { type RouteBuilder, type TypedRoute, route } from "./route.ts"

type ResourceHandlerFn<P, B> = (args: {
  readonly params: P
  readonly body: B
  readonly req: Request
  readonly url: URL
  readonly cookies: () => CookieMapLike
  readonly responseHeaders: Headers
  readonly defer: (fn: () => void | Promise<unknown>) => void
  readonly ctx: AppContext & Record<string, any>
}) => Promise<HandlerReturn> | HandlerReturn

export interface ResourceHandlers<T, U = Partial<T>> {
  readonly list?: ResourceHandlerFn<Record<string, string>, never>
  readonly get?: ResourceHandlerFn<{ id: string }, never>
  readonly create?: ResourceHandlerFn<Record<string, string>, T>
  readonly update?: ResourceHandlerFn<{ id: string }, U>
  readonly remove?: ResourceHandlerFn<{ id: string }, never>
}

export interface ResourceOptions {
  /** Human-readable resource name used for route metadata and tags. */
  readonly name?: string
  /** Expose generated CRUD endpoints as MCP tools. */
  readonly mcp?: boolean
}

export function resource<T, U = Partial<T>>(
  basePath: string,
  handlers: ResourceHandlers<T, U>,
  opts: ResourceOptions = {},
): readonly TypedRoute[] {
  const normalizedBase = normalizePrefix(basePath) || "/"
  const name = opts.name ?? normalizedBase.replace(/\//g, "")
  const out: TypedRoute[] = []

  const add = <M extends HttpMethod, P, B>(
    builder: RouteBuilder<M>,
    action: string,
    desc: string,
    fn: ResourceHandlerFn<P, B>,
    withBody: boolean,
  ): void => {
    out.push(
      builder
        .meta({
          name: `${name}.${action}`,
          tags: [name],
          ...(opts.mcp && { mcp: { description: `${desc} (${name})` } }),
        })
        .handle((c) =>
          fn({
            params: c.params as P,
            body: (withBody ? c.body : undefined) as B,
            req: c.req,
            get url() {
              return c.url
            },
            cookies: c.cookies,
            get responseHeaders() {
              return c.responseHeaders
            },
            get defer() {
              return c.defer
            },
            ctx: c.ctx,
          }),
        ),
    )
  }

  const itemPath = joinPaths(normalizedBase, ":id")
  if (handlers.list) add(route.get(normalizedBase), "list", "List", handlers.list, false)
  if (handlers.get) add(route.get(itemPath), "get", "Get", handlers.get, false)
  if (handlers.create) add(route.post(normalizedBase), "create", "Create", handlers.create, true)
  if (handlers.update) add(route.patch(itemPath), "update", "Update", handlers.update, true)
  if (handlers.remove) add(route.delete(itemPath), "remove", "Remove", handlers.remove, false)

  return out
}

export type ResourceMethod = Extract<HttpMethod, "GET" | "POST" | "PATCH" | "DELETE">
