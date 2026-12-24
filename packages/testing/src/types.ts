/**
 * Type-level test helpers. Re-exports `expectTypeOf` from expect-type
 * plus Hyper-shaped narrowing helpers.
 */

import type { HttpMethod, HyperApp, Route } from "@hyper/core"

export { expectTypeOf } from "expect-type"

type MutualEqual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never

type RouteMeta<R> = "__hyperRoute" extends keyof R ? NonNullable<R["__hyperRoute"]> : never

type RouteInput<R> =
  RouteMeta<R> extends {
    readonly params: infer P
    readonly query: infer Q
    readonly body: infer B
    readonly headers: infer H
  }
    ? { params: P; query: Q; body: B; headers: H }
    : never

type RouteOutput<R> = RouteMeta<R> extends { readonly output: infer O } ? O : never

export interface RouteAssertion<R> {
  readonly input: {
    toEqualTypeOf<T>(): [RouteInput<R>] extends [never] ? never : MutualEqual<RouteInput<R>, T>
  }
  readonly output: {
    toEqualTypeOf<T>(): [RouteOutput<R>] extends [never] ? never : MutualEqual<RouteOutput<R>, T>
  }
}

export function expectRoute<R>(_route: R): RouteAssertion<R> {
  return {
    input: { toEqualTypeOf: () => true as never },
    output: { toEqualTypeOf: () => true as never },
  }
}

/** Runtime helper used in compile-time-shaped tests — always true. */
export function expectApp(app: HyperApp): {
  hasRoute(entry: `${HttpMethod} ${string}`): boolean
} {
  return {
    hasRoute(entry) {
      const [method, path] = entry.split(" ") as [HttpMethod, string]
      return app.routeList.some((r: Route) => r.method === method && r.path === path)
    },
  }
}
