/**
 * group(prefix) — full composition API.
 *
 * - `.use(middleware)` — wraps every route in the group, in registration order
 * - `.meta(obj)` — merged into each route's meta
 * - `.add(...routes)` — register routes (paths rewritten with prefix)
 * - `.merge(otherGroup)` — absorb another group's routes+middleware
 * - `.prefix(more)` — return a new group rooted deeper
 * - `.lazy(() => import(...))` — code-splitting; resolved on first match
 *
 * Plain-object router shape:
 *   app({ router: { users: { create, get } } })
 * is equivalent to a group tree — the nested-object layout maps 1:1
 * into `api.users.create()` at the client.
 */

import { type Middleware, applyMiddleware } from "./middleware.ts"
import type { Route, RouteGroup, RouteMeta } from "./types.ts"

export type LazyGroup = () => Promise<{ default: GroupBuilder } | GroupBuilder>

export class GroupBuilder {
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
      // `.callable` skips middleware, so a grouped route doesn't expose it.
      const { callable: _dropped, ...route } = r as Route & { callable?: unknown }
      this.#entries.push({
        route: {
          ...route,
          path: joinPath(this.#prefix, r.path),
          meta: { ...this.#meta, ...r.meta },
        },
        middleware: [...this.#middleware],
      })
    }
    return this
  }

  /** Applies to every route in the group, whether added before or after. Runs in `.use()` order. */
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
    return new GroupBuilder(joinPath(this.#prefix, more))
  }

  merge(other: GroupBuilder): GroupBuilder {
    // Merged routes already carry their full path; don't re-prefix.
    for (const r of other.build().routes) {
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

  /** Resolve lazy groups (called by app() at construction). */
  async resolve(): Promise<void> {
    for (const loader of this.#lazyLoaders) {
      const mod = await loader()
      const g = mod instanceof GroupBuilder ? mod : mod.default
      await g.resolve()
      this.merge(g)
    }
  }

  build(): RouteGroup {
    return this._buildGroup()
  }

  /** Internal alias used by `app()` so Bun `--trim` does not mistake `.build()` for `Bun.build`. */
  _buildGroup(): RouteGroup {
    return {
      prefix: this.#prefix,
      routes: this.#entries.map((e) => applyMiddleware(e.route, e.middleware, e.route.path)),
    }
  }

  /**
   * Invoke a route as a function (integration tests, projections).
   * Runs the group's middleware.
   */
  async call<T = unknown>(
    method: string,
    path: string,
    input: {
      params?: Record<string, unknown>
      query?: Record<string, unknown>
      body?: unknown
      headers?: Record<string, string>
      req?: Request
    } = {},
  ): Promise<T> {
    const { routes } = this.build()
    const full = joinPath("", path)
    const match = routes.find((r) => r.method === method.toUpperCase() && r.path === full)
    if (!match) throw new Error(`group.call: no route ${method} ${full}`)
    const req = input.req ?? new Request(`http://local${full}`, { method })
    const result = await match.handler({
      req,
      url: new URL(req.url),
      params: (input.params ?? {}) as Record<string, string>,
      query: new URLSearchParams((input.query as Record<string, string> | undefined) ?? {}),
      headers: new Headers((input.headers ?? {}) as Record<string, string>),
      body: input.body,
      ctx: {} as unknown as import("./types.ts").AppContext,
      cookies: () => new Bun.CookieMap(req.headers.get("cookie") ?? ""),
      responseHeaders: new Headers(),
    })
    return result as T
  }
}

export function group(prefix = ""): GroupBuilder {
  return new GroupBuilder(prefix)
}

/** Create a lazy group placeholder. */
export function lazy(loader: LazyGroup): GroupBuilder {
  const g = new GroupBuilder()
  g.lazy(loader)
  return g
}

function normalizePrefix(p: string): string {
  if (p === "" || p === "/") return ""
  let out = p.startsWith("/") ? p : `/${p}`
  if (out.endsWith("/")) out = out.slice(0, -1)
  return out
}

function joinPath(prefix: string, rest: string): string {
  const r = rest.startsWith("/") ? rest : `/${rest}`
  if (prefix === "") return r
  return `${prefix}${r}`
}

// Plain-object router to GroupBuilder.

/**
 * A plain-object router. Nested records of routes or
 * sub-routers become a group tree. Paths come from the route's own
 * `.path`; object keys provide the typed-client namespace only.
 */
export interface PlainRouter {
  [key: string]: Route | PlainRouter
}

export function fromPlainRouter(router: PlainRouter, prefix = ""): GroupBuilder {
  const g = new GroupBuilder(prefix)
  walk(router, g)
  return g
}

function walk(router: PlainRouter, g: GroupBuilder): void {
  for (const v of Object.values(router)) {
    if (isRoute(v)) g.add(v)
    else walk(v, g)
  }
}

function isRoute(x: unknown): x is Route {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof (x as { handler?: unknown }).handler === "function" &&
    typeof (x as { method?: unknown }).method === "string" &&
    typeof (x as { path?: unknown }).path === "string"
  )
}
