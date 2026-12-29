/**
 * `@hyper/tanstack-query` — Official TanStack Query v5 integration for Hyper.
 *
 * Framework-agnostic core built on `@tanstack/query-core` (works with React, Vue,
 * Solid, Svelte, Angular, React Native, and vanilla `QueryClient`).
 * For React's `<HyperQueryProvider>` and `useHyper()`, import from
 * `@hyper/tanstack-query/react`.
 */

export { createHyperQuery } from "./query.ts"
export type {
  CreateHyperQueryOptions,
  GetPaths,
  HasRequiredKeys,
  HyperInfiniteQueryOptions,
  HyperInfiniteQueryResult,
  HyperInvalidateOption,
  HyperMutationExtraOptions,
  HyperMutationOptionsResult,
  HyperQueryClient,
  HyperQueryExtraOptions,
  HyperQueryKey,
  HyperQueryOptionsResult,
  HyperSkippableQueryOptionsResult,
  HyperStreamExtraOptions,
  InferQueryData,
  InferQueryError,
  InvalidateTarget,
  MutationHttpMethod,
  MutationMethods,
  PathsForMethod,
  RouteDataOf,
  RouteDefOf,
  RouteErrorOf,
  RouteInputOf,
  RouteKeyInputOf,
  RouteStreamEventOf,
  SseGetPaths,
  TaggedQueryKey,
} from "./types.ts"
