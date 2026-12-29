/**
 * Framework-agnostic TanStack Query v5 client (`createHyperQuery<App>()`) built on
 * `@tanstack/query-core` and `@hyper/client`.
 */

import {
  type ExtractAppRoutes,
  type RpcClient,
  type Transport,
  createClient,
  createRpcClient,
  fetchTransport,
} from "@hyper/client"
import type { RouteMap } from "@hyper/core"
import {
  type QueryFilters,
  type QueryFunction,
  experimental_streamedQuery,
  skipToken,
} from "@tanstack/query-core"
import type { CreateHyperQueryOptions, HyperQueryClient, HyperQueryKey } from "./types.ts"

const DEFAULT_MAX_STREAM_CHUNKS = 100

interface ExtractedRequestParts {
  readonly params?: Record<string, string | number>
  readonly query?: Record<string, unknown>
  readonly headers?: Record<string, string>
  readonly maxEventBytes?: number
  readonly rest: Record<string, unknown>
}

function cleanRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const out: Record<string, unknown> = {}
  let hasAny = false
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue
    out[k] = v
    hasAny = true
  }
  return hasAny ? out : undefined
}

function extractRequestParts(options: Record<string, unknown> | undefined): ExtractedRequestParts {
  if (!options) return { rest: {} }
  const { params, query, headers, maxEventBytes, ...rest } = options
  const cleanedParams = cleanRecord(params) as Record<string, string | number> | undefined
  const cleanedQuery = cleanRecord(query)
  const cleanedHeaders = cleanRecord(headers) as Record<string, string> | undefined
  return {
    ...(cleanedParams !== undefined && { params: cleanedParams }),
    ...(cleanedQuery !== undefined && { query: cleanedQuery }),
    ...(cleanedHeaders !== undefined && { headers: cleanedHeaders }),
    ...(typeof maxEventBytes === "number" && { maxEventBytes }),
    rest,
  }
}

function buildKey(
  prefix: string,
  method: string,
  path: string,
  params?: Record<string, string | number>,
  query?: Record<string, unknown>,
  suffix?: string,
): HyperQueryKey {
  const scope: Record<string, unknown> = {}
  let hasScope = false
  if (params !== undefined) {
    scope.params = params
    hasScope = true
  }
  if (query !== undefined) {
    scope.query = query
    hasScope = true
  }
  if (suffix !== undefined) {
    return hasScope
      ? Object.freeze([prefix, method, path, suffix, scope])
      : Object.freeze([prefix, method, path, suffix])
  }
  return hasScope
    ? Object.freeze([prefix, method, path, scope])
    : Object.freeze([prefix, method, path])
}

function normalizeInvalidateTarget(prefix: string, target: unknown): QueryFilters {
  if (typeof target === "string") {
    return { queryKey: Object.freeze([prefix, "GET", target]) }
  }
  if (Array.isArray(target)) {
    return { queryKey: target }
  }
  return target as QueryFilters
}

function resolveTransport(options: CreateHyperQueryOptions): Transport {
  if (options.transport) return options.transport
  return fetchTransport({
    baseUrl: options.baseUrl ?? "",
    ...(options.headers !== undefined && { headers: options.headers }),
    ...(options.fetch !== undefined && { fetch: options.fetch }),
  })
}

/**
 * Create a route-typed TanStack Query v5 client for a Hyper `App`.
 *
 * Defaults to same-origin (`baseUrl: ""`) so Bun `.page()` apps require zero
 * transport configuration:
 *
 * ```ts
 * import { createHyperQuery } from "@hyper/tanstack-query"
 * import type { App } from "../app.ts"
 *
 * export const hyper = createHyperQuery<App>()
 * ```
 */
export function createHyperQuery<App, Routes extends RouteMap = ExtractAppRoutes<App>>(
  options: CreateHyperQueryOptions = {},
): HyperQueryClient<App, Routes> {
  const prefix = options.keyPrefix ?? "hyper"
  const transport = resolveTransport(options)
  const contract = createClient(transport)
  let rpcClient: RpcClient<App, true> | undefined

  const queryKey = (
    path: string,
    input?: {
      readonly params?: Record<string, string | number>
      readonly query?: Record<string, unknown>
    },
  ): HyperQueryKey => {
    const cleanedParams = cleanRecord(input?.params) as Record<string, string | number> | undefined
    const cleanedQuery = cleanRecord(input?.query)
    return buildKey(prefix, "GET", path, cleanedParams, cleanedQuery)
  }

  const queryFilter = (
    path: string,
    input?: {
      readonly params?: Record<string, string | number>
      readonly query?: Record<string, unknown>
    },
    filters?: Omit<QueryFilters, "queryKey">,
  ): QueryFilters => ({
    ...filters,
    queryKey: queryKey(path, input),
  })

  const mutationKey = (method: string, path: string): HyperQueryKey =>
    Object.freeze([prefix, method, path])

  const query = (path: string, opts?: unknown): Record<string, unknown> => {
    if (opts === skipToken) {
      return {
        queryKey: buildKey(prefix, "GET", path),
        queryFn: skipToken,
      }
    }
    const {
      params,
      query: queryParams,
      headers,
      maxEventBytes,
      rest,
    } = extractRequestParts(opts as Record<string, unknown> | undefined)
    const key = buildKey(prefix, "GET", path, params, queryParams)
    return {
      ...rest,
      queryKey: key,
      queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
        contract.call({
          method: "GET",
          path,
          ...(params !== undefined && { params }),
          ...(queryParams !== undefined && { query: queryParams }),
          ...(headers !== undefined && { headers }),
          ...(maxEventBytes !== undefined && { maxEventBytes }),
          signal,
        }),
    }
  }

  const infiniteQuery = (
    path: string,
    opts: {
      readonly input: (pageParam: unknown) => Record<string, unknown> | undefined
      readonly queryKeyInput?: {
        readonly params?: Record<string, string | number>
        readonly query?: Record<string, unknown>
      }
      readonly [k: string]: unknown
    },
  ): Record<string, unknown> => {
    const { input, queryKeyInput, ...rest } = opts
    const keyParams = cleanRecord(queryKeyInput?.params) as
      Record<string, string | number> | undefined
    const keyQuery = cleanRecord(queryKeyInput?.query)
    const key = buildKey(prefix, "GET", path, keyParams, keyQuery, "infinite")
    return {
      ...rest,
      queryKey: key,
      queryFn: ({
        pageParam,
        signal,
      }: {
        readonly pageParam: unknown
        readonly signal: AbortSignal
      }) => {
        const pageInput = input(pageParam) ?? {}
        const parts = extractRequestParts(pageInput)
        return contract.call({
          method: "GET",
          path,
          ...(parts.params !== undefined && { params: parts.params }),
          ...(parts.query !== undefined && { query: parts.query }),
          ...(parts.headers !== undefined && { headers: parts.headers }),
          ...(parts.maxEventBytes !== undefined && { maxEventBytes: parts.maxEventBytes }),
          signal,
        })
      },
    }
  }

  const stream = (path: string, opts?: unknown): Record<string, unknown> => {
    if (opts === skipToken) {
      return {
        queryKey: buildKey(prefix, "GET", path),
        queryFn: skipToken,
      }
    }
    const {
      params,
      query: queryParams,
      headers,
      maxEventBytes,
      rest,
    } = extractRequestParts(opts as Record<string, unknown> | undefined)
    const { refetchMode, maxChunks, reducer, initialValue, ...rqRest } = rest as {
      readonly refetchMode?: "append" | "reset" | "replace"
      readonly maxChunks?: number
      readonly reducer?: (acc: unknown, chunk: unknown) => unknown
      readonly initialValue?: unknown
      readonly [k: string]: unknown
    }
    const key = buildKey(prefix, "GET", path, params, queryParams)

    const streamFn = async ({ signal }: { readonly signal: AbortSignal }) => {
      const iterable = await contract.call<AsyncIterable<unknown>>({
        method: "GET",
        path,
        ...(params !== undefined && { params }),
        ...(queryParams !== undefined && { query: queryParams }),
        ...(headers !== undefined && { headers }),
        ...(maxEventBytes !== undefined && { maxEventBytes }),
        signal,
      })
      return iterable
    }

    let queryFn: QueryFunction<unknown, HyperQueryKey>
    if (reducer !== undefined) {
      queryFn = experimental_streamedQuery({
        streamFn,
        reducer,
        initialValue,
        ...(refetchMode !== undefined && { refetchMode }),
      })
    } else {
      const cap = maxChunks === undefined ? DEFAULT_MAX_STREAM_CHUNKS : maxChunks
      const bounded = cap > 0 && Number.isFinite(cap)
      queryFn = experimental_streamedQuery({
        streamFn,
        ...(refetchMode !== undefined && { refetchMode }),
        ...(bounded && {
          initialValue: [] as unknown[],
          reducer: (acc: unknown[], chunk: unknown) =>
            acc.length >= cap ? [...acc.slice(acc.length - cap + 1), chunk] : [...acc, chunk],
        }),
      })
    }

    return {
      ...rqRest,
      queryKey: key,
      queryFn,
    }
  }

  const mutation = (
    method: string,
    path: string,
    opts?: Record<string, unknown>,
  ): Record<string, unknown> => {
    const key = mutationKey(method, path)
    const { invalidate, onSuccess, ...rqRest } = (opts ?? {}) as {
      readonly invalidate?: unknown
      readonly onSuccess?: (
        data: unknown,
        variables: unknown,
        onMutateResult: unknown,
        context: { readonly client: { invalidateQueries: (f: QueryFilters) => Promise<void> } },
      ) => unknown
      readonly [k: string]: unknown
    }

    const wrappedOnSuccess =
      invalidate !== undefined
        ? async (
            data: unknown,
            variables: unknown,
            onMutateResult: unknown,
            context: {
              readonly client: { invalidateQueries: (f: QueryFilters) => Promise<void> }
            },
          ) => {
            const raw = typeof invalidate === "function" ? invalidate(data, variables) : invalidate
            const targets = Array.isArray(raw) && !isKeyTuple(raw, prefix) ? raw : [raw]
            if (context?.client) {
              await Promise.all(
                targets
                  .filter((t) => t !== undefined && t !== null)
                  .map((t) =>
                    context.client.invalidateQueries(normalizeInvalidateTarget(prefix, t)),
                  ),
              )
            }
            return onSuccess?.(data, variables, onMutateResult, context)
          }
        : onSuccess

    return {
      ...rqRest,
      mutationKey: key,
      mutationFn: (variables?: Record<string, unknown>) => {
        const {
          params,
          query: queryParams,
          headers,
          maxEventBytes,
        } = extractRequestParts(variables)
        const body = variables && "body" in variables ? variables.body : undefined
        return contract.call({
          method,
          path,
          ...(params !== undefined && { params }),
          ...(queryParams !== undefined && { query: queryParams }),
          ...(body !== undefined && { body }),
          ...(headers !== undefined && { headers }),
          ...(maxEventBytes !== undefined && { maxEventBytes }),
        })
      },
      ...(wrappedOnSuccess !== undefined && { onSuccess: wrappedOnSuccess }),
    }
  }

  return {
    get client(): RpcClient<App, true> {
      return (rpcClient ??= createRpcClient<App>(transport, { resultTypes: true }))
    },
    query,
    infiniteQuery,
    stream,
    mutation,
    queryKey,
    queryFilter,
    mutationKey,
  } as unknown as HyperQueryClient<App, Routes>
}

function isInvalidateTargetItem(item: unknown): boolean {
  if (typeof item === "string") return item.startsWith("/")
  if (Array.isArray(item)) return true
  return typeof item === "object" && item !== null
}

function isKeyTuple(value: readonly unknown[], prefix: string): boolean {
  // Distinguishes a single QueryKey tuple (`["hyper", "GET", "/api/todos"]` or `["custom", 123]`)
  // from an array of invalidation targets (`["/api/todos", "/api/users"]` or `[hyper.queryKey(...)]`).
  if (value.length === 0) return false
  if (value[0] === prefix && typeof value[1] === "string") return true
  return !value.every(isInvalidateTargetItem)
}
