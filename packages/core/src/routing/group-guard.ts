/**
 * Guard schema composition and fail-closed route wrapping for `GroupBuilder.guard()`.
 */

import type { Middleware } from "../runtime/middleware.ts"
import {
  type StandardSchemaV1,
  type StandardSchemaV1Result,
  isThenable,
} from "../schema/standard.ts"
import { isForbiddenJsonKey } from "../security/defaults.ts"
import type { HttpMethod, Route } from "../types.ts"

export interface GroupGuardOptions<
  P extends StandardSchemaV1 | undefined = StandardSchemaV1 | undefined,
  Q extends StandardSchemaV1 | undefined = StandardSchemaV1 | undefined,
  H extends StandardSchemaV1 | undefined = StandardSchemaV1 | undefined,
> {
  readonly params?: P
  readonly query?: Q
  readonly headers?: H
  readonly use?: readonly Middleware[]
  readonly throws?: Record<number, StandardSchemaV1>
}

export interface GroupGuardTypes<
  Params = unknown,
  Query = unknown,
  HeadersT = unknown,
  Errors = never,
> {
  readonly params: Params
  readonly query: Query
  readonly headers: HeadersT
  readonly errors: Errors
}

export interface GuardState {
  readonly params?: StandardSchemaV1
  readonly query?: StandardSchemaV1
  readonly headers?: StandardSchemaV1
  readonly throws?: Record<number, StandardSchemaV1>
}

let composedSchemasMap: WeakMap<StandardSchemaV1, readonly StandardSchemaV1[]> | null = null

/** Return the constituent Standard Schemas of a composed guard schema (or `[schema]` otherwise). */
export function unwrapComposedSchemas(schema: StandardSchemaV1): readonly StandardSchemaV1[] {
  return composedSchemasMap?.get(schema) ?? [schema]
}

function recordComposedSchemas(
  wrapper: StandardSchemaV1,
  parts: readonly StandardSchemaV1[],
): void {
  ;(composedSchemasMap ??= new WeakMap()).set(wrapper, parts)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

export function safeMergeObjects(a: object, b: object): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(a)) {
    if (!isForbiddenJsonKey(k)) out[k] = v
  }
  for (const [k, v] of Object.entries(b)) {
    if (!isForbiddenJsonKey(k)) out[k] = v
  }
  return out
}

/** Compose an outer guard schema and an inner schema so both always run (outer first, fail-closed). */
function combineStandardSchemas(
  outer: StandardSchemaV1 | undefined,
  inner: StandardSchemaV1 | undefined,
): StandardSchemaV1 | undefined {
  if (!outer) return inner
  if (!inner) return outer
  const outerStd = outer["~standard"]
  const innerStd = inner["~standard"]

  const finishInner = (
    outerVal: unknown,
    innerRes: StandardSchemaV1Result<unknown>,
  ): StandardSchemaV1Result<unknown> =>
    innerRes.issues
      ? innerRes
      : {
          value:
            isPlainObject(outerVal) && isPlainObject(innerRes.value)
              ? safeMergeObjects(outerVal, innerRes.value)
              : innerRes.value,
        }

  const runInner = (
    outerVal: unknown,
    raw: unknown,
  ): StandardSchemaV1Result<unknown> | Promise<StandardSchemaV1Result<unknown>> => {
    const innerRes = innerStd.validate(raw)
    return isThenable<StandardSchemaV1Result<unknown>>(innerRes)
      ? Promise.resolve(innerRes).then((res) => finishInner(outerVal, res))
      : finishInner(outerVal, innerRes)
  }

  const combined: StandardSchemaV1 = {
    "~standard": {
      version: 1,
      vendor: "@hyper/core",
      validate(raw: unknown) {
        const outerRes = outerStd.validate(raw)
        if (isThenable<StandardSchemaV1Result<unknown>>(outerRes)) {
          return Promise.resolve(outerRes).then((res) =>
            res.issues ? res : runInner(res.value, raw),
          )
        }
        return outerRes.issues ? outerRes : runInner(outerRes.value, raw)
      },
    },
  }
  recordComposedSchemas(combined, [
    ...unwrapComposedSchemas(outer),
    ...unwrapComposedSchemas(inner),
  ])
  return combined
}

export function composeGuardState(prev: GuardState, opts: GroupGuardOptions): GuardState {
  const params = combineStandardSchemas(prev.params, opts.params)
  const query = combineStandardSchemas(prev.query, opts.query)
  const headers = combineStandardSchemas(prev.headers, opts.headers)
  const throws = prev.throws || opts.throws ? { ...prev.throws, ...opts.throws } : undefined
  return {
    ...(params !== undefined && { params }),
    ...(query !== undefined && { query }),
    ...(headers !== undefined && { headers }),
    ...(throws !== undefined && { throws }),
  }
}

let wrappedGuardParamsMap: WeakMap<StandardSchemaV1, StandardSchemaV1> | null = null

/** Preserve raw route params (e.g. `:itemId`) alongside guard-validated prefix params (e.g. `:orgId`). */
function wrapGuardParams(guardParams: StandardSchemaV1): StandardSchemaV1 {
  const std = guardParams["~standard"]
  const merge = (
    raw: unknown,
    res: StandardSchemaV1Result<unknown>,
  ): StandardSchemaV1Result<unknown> => {
    if (res.issues) return res
    const val = res.value
    return {
      value:
        typeof raw === "object" && raw !== null && !Array.isArray(raw) && isPlainObject(val)
          ? safeMergeObjects(raw, val)
          : val,
    }
  }
  const wrapped: StandardSchemaV1 = {
    "~standard": {
      version: 1,
      vendor: "@hyper/core",
      validate(raw: unknown) {
        const r = std.validate(raw)
        return isThenable<StandardSchemaV1Result<unknown>>(r)
          ? Promise.resolve(r).then((res) => merge(raw, res))
          : merge(raw, r)
      },
    },
  }
  ;(wrappedGuardParamsMap ??= new WeakMap()).set(wrapped, guardParams)
  recordComposedSchemas(wrapped, unwrapComposedSchemas(guardParams))
  return wrapped
}

export function applyGuardToRoute<M extends HttpMethod>(
  route: Route<M>,
  guard: GuardState,
): Route<M> {
  const hasSchemaGuard =
    guard.params !== undefined || guard.query !== undefined || guard.headers !== undefined
  const mergedThrows =
    guard.throws !== undefined
      ? route.throws !== undefined
        ? { ...guard.throws, ...route.throws }
        : { ...guard.throws }
      : route.throws
  if (!hasSchemaGuard) {
    return mergedThrows !== route.throws && mergedThrows !== undefined
      ? { ...route, throws: mergedThrows }
      : route
  }
  const { staticResponse: _dropped, ...rest } = route
  let params: StandardSchemaV1 | undefined = route.params
  if (guard.params) {
    if (!route.params) {
      params = wrapGuardParams(guard.params)
    } else {
      const unwrappedInner = wrappedGuardParamsMap?.get(route.params)
      params =
        unwrappedInner !== undefined
          ? wrapGuardParams(combineStandardSchemas(guard.params, unwrappedInner)!)
          : combineStandardSchemas(guard.params, route.params)
    }
  }
  const query = combineStandardSchemas(guard.query, route.query)
  const headers = combineStandardSchemas(guard.headers, route.headers)
  return {
    ...rest,
    kind: "fn",
    ...(params !== undefined && { params }),
    ...(query !== undefined && { query }),
    ...(headers !== undefined && { headers }),
    ...(mergedThrows !== undefined && { throws: mergedThrows }),
  }
}
