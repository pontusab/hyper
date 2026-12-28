/**
 * Pure route path normalization, joining, and structural route/group guards.
 */

import type { GroupConfigEntry, HttpMethod, PlainRouterConfig, Route } from "../types.ts"
import type { RouteMap } from "./route-map.ts"

/** All 7 HTTP methods registered by `.all()` and `.mount()`. */
export const ALL_HTTP_METHODS: readonly HttpMethod[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]

/** Structural interface for any `GroupBuilder` carrying compile-time route metadata. */
export interface GroupBuilderLike<Routes extends RouteMap = RouteMap> extends GroupConfigEntry {
  readonly __hyperGroupRoutes?: Routes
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

export function isGroupBuilderLike(x: unknown): x is GroupBuilderLike {
  return (
    typeof x === "object" &&
    x !== null &&
    "toRouteGroup" in x &&
    typeof x.toRouteGroup === "function"
  )
}

export function isRoute(x: unknown): x is Route {
  return (
    typeof x === "object" &&
    x !== null &&
    "method" in x &&
    typeof x.method === "string" &&
    "path" in x &&
    typeof x.path === "string" &&
    "handler" in x &&
    typeof x.handler === "function" &&
    "kind" in x &&
    typeof x.kind === "string"
  )
}

/** Flatten a nested plain-object router tree into prefixed `Route[]` without instantiating `GroupBuilder`. */
export function flattenPlainRouter(router: PlainRouterConfig, prefix = ""): Route[] {
  const norm = normalizePrefix(prefix)
  const routes: Route[] = []
  const visit = (node: PlainRouterConfig): void => {
    for (const v of Object.values(node)) {
      if (isRoute(v)) {
        routes.push(norm ? { ...v, path: joinPaths(norm, v.path) } : v)
      } else {
        visit(v)
      }
    }
  }
  visit(router)
  return routes
}
