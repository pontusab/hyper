/**
 * Unwrap Hyper `Result<T, E>` promises for React 19 `use()`, Suspense, and `<ErrorBoundary>`.
 */

import type { Result } from "@hyper/client"

/**
 * Resolve a Hyper `Result<T, E>` promise into `T` on success or throw the typed
 * error payload `E` on failure so React 19 `use()` and `<ErrorBoundary>` receive
 * the structured error directly.
 */
export async function unwrapResult<T, E>(promise: Promise<Result<T, E>>): Promise<T> {
  const res = await promise
  if (res.ok) return res.data
  throw res.error
}
