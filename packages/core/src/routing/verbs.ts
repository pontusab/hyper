/**
 * HTTP verb route-builder factories (`route.get`, `route.post`, ...).
 * Split out so body-bearing verbs attach `BODY_RUNTIME` while GET-only apps tree-shake `request.ts`.
 */

import { BODY_RUNTIME } from "../http/request.ts"
import type { AppContext, HttpMethod, Route } from "../types.ts"
import type { PathParams } from "./path-params.ts"
import { RouteBuilder } from "./route.ts"

const BODY_CAPS = { body: BODY_RUNTIME } as const

type VerbBuilder<M extends HttpMethod, P extends string> = RouteBuilder<
  M,
  PathParams<P>,
  unknown,
  unknown,
  unknown,
  AppContext,
  P
>

export const get = <P extends string>(path: P): VerbBuilder<"GET", P> =>
  new RouteBuilder("GET", path)

export const head = <P extends string>(path: P): VerbBuilder<"HEAD", P> =>
  new RouteBuilder("HEAD", path)

export const options = <P extends string>(path: P): VerbBuilder<"OPTIONS", P> =>
  new RouteBuilder("OPTIONS", path)

export const post = <P extends string>(path: P): VerbBuilder<"POST", P> =>
  new RouteBuilder("POST", path, undefined, BODY_CAPS)

export const put = <P extends string>(path: P): VerbBuilder<"PUT", P> =>
  new RouteBuilder("PUT", path, undefined, BODY_CAPS)

export const patch = <P extends string>(path: P): VerbBuilder<"PATCH", P> =>
  new RouteBuilder("PATCH", path, undefined, BODY_CAPS)

const del = <P extends string>(path: P): VerbBuilder<"DELETE", P> =>
  new RouteBuilder("DELETE", path, undefined, BODY_CAPS)

export { del as delete }

export type Verb = Route["method"]
