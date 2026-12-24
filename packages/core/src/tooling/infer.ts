/**
 * Compile-time type utilities for deriving route input/output/context shapes from a router tree.
 */

import type { TypedRoute } from "../routing/route.ts"
import type { AppContext, Route } from "../types.ts"

/** Any nested plain-object router branch. */
export type RouterLike = { [key: string]: Route | RouterLike }

/** Extract validated input types from a router tree while preserving namespace structure. */
export type InferRouterInputs<R> = {
  [K in keyof R]: R[K] extends TypedRoute<infer _M, infer P, infer Q, infer B, infer H, infer _O>
    ? { params: P; query: Q; body: B; headers: H }
    : R[K] extends Route
      ? unknown
      : R[K] extends RouterLike
        ? InferRouterInputs<R[K]>
        : never
}

/** Extract resolved handler return types from a router tree. */
export type InferRouterOutputs<R> = {
  [K in keyof R]: R[K] extends TypedRoute<infer _M, infer _P, infer _Q, infer _B, infer _H, infer O>
    ? Awaited<O>
    : R[K] extends Route
      ? unknown
      : R[K] extends RouterLike
        ? InferRouterOutputs<R[K]>
        : never
}

/** Shared context type used by routes in the tree. */
export type InferRouterCtx<_R> = AppContext
