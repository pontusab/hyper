/**
 * `@hyper/react` — React 19 integration for Hyper.
 *
 * Browser-safe exports (`createIsomorphicClient`, `unwrapResult`) live at the root;
 * server rendering and React Email helpers live on `@hyper/react/server`.
 * For TanStack Query v5 (`useQuery`, `useMutation`, `<HyperQueryProvider>`), use
 * `@hyper/tanstack-query`.
 */

export { type IsomorphicClientOptions, createIsomorphicClient } from "./isomorphic.ts"
export { unwrapResult } from "./result.ts"
