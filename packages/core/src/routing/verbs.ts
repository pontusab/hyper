/**
 * Tree-shakeable HTTP verb factories re-exported as `export * as route from "./routing/verbs.ts"`.
 * Read-only verbs (`get`, `head`, `options`) omit `BODY_RUNTIME` so GET-only apps drop `request.ts`.
 */

import { BODY_RUNTIME } from "../http/request.ts"
import type { Route } from "../types.ts"
import type { PathParams } from "./path-params.ts"
import { RouteBuilder } from "./route.ts"

const BODY_CAPS = { body: BODY_RUNTIME } as const

export const get = <P extends string>(path: P): RouteBuilder<"GET", PathParams<P>> =>
  new RouteBuilder<"GET", PathParams<P>>("GET", path)

export const head = <P extends string>(path: P): RouteBuilder<"HEAD", PathParams<P>> =>
  new RouteBuilder<"HEAD", PathParams<P>>("HEAD", path)

export const options = <P extends string>(path: P): RouteBuilder<"OPTIONS", PathParams<P>> =>
  new RouteBuilder<"OPTIONS", PathParams<P>>("OPTIONS", path)

export const post = <P extends string>(path: P): RouteBuilder<"POST", PathParams<P>> =>
  new RouteBuilder<"POST", PathParams<P>>("POST", path, undefined, BODY_CAPS)

export const put = <P extends string>(path: P): RouteBuilder<"PUT", PathParams<P>> =>
  new RouteBuilder<"PUT", PathParams<P>>("PUT", path, undefined, BODY_CAPS)

export const patch = <P extends string>(path: P): RouteBuilder<"PATCH", PathParams<P>> =>
  new RouteBuilder<"PATCH", PathParams<P>>("PATCH", path, undefined, BODY_CAPS)

const del = <P extends string>(path: P): RouteBuilder<"DELETE", PathParams<P>> =>
  new RouteBuilder<"DELETE", PathParams<P>>("DELETE", path, undefined, BODY_CAPS)

export { del as delete }

export const lazy = async <R extends Route>(
  loader: () => Promise<{ default: R } | R>,
): Promise<R> => {
  const mod = await loader()
  return mod && typeof mod === "object" && "default" in mod ? mod.default : mod
}
