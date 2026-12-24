/**
 * Prefixed route groups (`group()`), lazy code-split groups (`lazy()`),
 * plain-object router trees (`fromPlainRouter()`), and shared path helpers.
 */

import { RequestContext } from "../runtime/context.ts"
import { type Middleware, applyMiddleware } from "../runtime/middleware.ts"
import {
  type GroupConfigEntry,
  type PlainRouterConfig,
  type Route,
  type RouteGroup,
  type RouteMeta,
  toAppContext,
} from "../types.ts"

export type LazyGroup = () => Promise<{ default: GroupBuilder } | GroupBuilder>

export type PlainRouter = PlainRouterConfig

export class GroupBuilder implements GroupConfigEntry {
  readonly #prefix: string
  readonly #entries: { route: Route; middleware: Middleware[] }[] = []
  readonly #middleware: Middleware[] = []
  readonly #meta: RouteMeta = {}
  readonly #lazyLoaders: LazyGroup[] = []

  constructor(prefix = "") {
    this.#prefix = normalizePrefix(prefix)
  }

  add(...routes: Route[]): GroupBuilder {
    for (const r of routes) {
      this.#entries.push({
        route: {
          ...r,
          path: joinPaths(this.#prefix, r.path),
          meta: { ...this.#meta, ...r.meta },
        },
        middleware: [...this.#middleware],
      })
    }
    return this
  }

  /** Attach middleware to every route in the group (existing and future) in registration order. */
  use(mw: Middleware): GroupBuilder {
    this.#middleware.push(mw)
    for (const e of this.#entries) e.middleware.push(mw)
    return this
  }

  meta(meta: RouteMeta): GroupBuilder {
    Object.assign(this.#meta, meta)
    for (const e of this.#entries) e.route = { ...e.route, meta: { ...meta, ...e.route.meta } }
    return this
  }

  prefix(more: string): GroupBuilder {
    return new GroupBuilder(joinPaths(this.#prefix, more))
  }

  merge(other: GroupBuilder): GroupBuilder {
    // Merged routes already include their own prefix.
    for (const r of other.toRouteGroup().routes) {
      this.#entries.push({
        route: { ...r, meta: { ...this.#meta, ...r.meta } },
        middleware: [...this.#middleware],
      })
    }
    return this
  }

  lazy(loader: LazyGroup): GroupBuilder {
    this.#lazyLoaders.push(loader)
    return this
  }

  async resolve(): Promise<void> {
    for (const loader of this.#lazyLoaders) {
      const mod = await loader()
      const g = mod instanceof GroupBuilder ? mod : mod.default
      await g.resolve()
      this.merge(g)
    }
  }

  /** Materialize the flattened `RouteGroup` (named distinctly from `.build()` for Bun `--trim`). */
  toRouteGroup(): RouteGroup {
    return {
      prefix: this.#prefix,
      routes: this.#entries.map((e) => applyMiddleware(e.route, e.middleware, e.route.path)),
    }
  }

  build(): RouteGroup {
    return this.toRouteGroup()
  }

  /** Invoke a matched route in the group directly, including group middleware. */
  async call<T = unknown>(
    method: string,
    path: string,
    input: {
      readonly params?: Record<string, unknown>
      readonly query?: Record<string, unknown>
      readonly body?: unknown
      readonly headers?: Record<string, string>
      readonly req?: Request
    } = {},
  ): Promise<T> {
    const { routes } = this.toRouteGroup()
    const full = joinPaths("", path)
    const match = routes.find((r) => r.method === method.toUpperCase() && r.path === full)
    if (!match) throw new Error(`group.call: no route ${method} ${full}`)
    const req =
      input.req ??
      new Request(`http://local${full}`, {
        method,
        ...(input.headers !== undefined && { headers: input.headers }),
      })
    const ictx = new RequestContext(
      req,
      (input.params ?? {}) as Record<string, string>,
      toAppContext({}),
      input.body,
    )
    if (input.query !== undefined) ictx.setParsedQuery(input.query)
    if (input.headers !== undefined) ictx.setParsedHeaders(input.headers)
    const result = await match.handler(ictx)
    return (result instanceof Response ? ictx.applyResponseSideEffects(result) : result) as T
  }
}

export function group(prefix = ""): GroupBuilder {
  return new GroupBuilder(prefix)
}

export function lazy(loader: LazyGroup): GroupBuilder {
  return new GroupBuilder().lazy(loader)
}

export function normalizePrefix(p: string): string {
  if (p === "" || p === "/") return ""
  let out = p.startsWith("/") ? p : `/${p}`
  if (out.endsWith("/")) out = out.slice(0, -1)
  return out
}

/** Combine a prefix and route path cleanly (`joinPaths("/users", "/") === "/users"`). */
export function joinPaths(prefix: string, rest: string): string {
  const p = prefix === "" || prefix === "/" ? "" : prefix
  const r = rest === "" || rest === "/" ? "" : rest.startsWith("/") ? rest : `/${rest}`
  if (p === "" && r === "") return "/"
  if (p === "") return r
  if (r === "") return p
  return `${p}${r}`
}

export function fromPlainRouter(router: PlainRouterConfig, prefix = ""): GroupBuilder {
  const g = new GroupBuilder(prefix)
  walk(router, g)
  return g
}

function walk(router: PlainRouterConfig, g: GroupBuilder): void {
  for (const v of Object.values(router)) {
    if (isRoute(v)) g.add(v)
    else walk(v, g)
  }
}

export function isRoute(x: unknown): x is Route {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof (x as Route).method === "string" &&
    typeof (x as Route).path === "string" &&
    typeof (x as Route).handler === "function" &&
    typeof (x as Route).kind === "string"
  )
}
