/**
 * TanStack Query helpers — tiny wrappers that build queryKey/queryFn or
 * mutationFn pairs from a generated client function.
 *
 * These do not depend on @tanstack/react-query at compile time.
 */

/** A generated client method. `method` and `path` identify it in query keys. */
export interface ClientMethod<I, T> {
  (input: I): Promise<T>
  readonly method: string
  readonly path: string
}

export function queryOptions<I, T>(
  leaf: ClientMethod<I, T>,
  ...[input]: undefined extends I ? [input?: I] : [input: I]
): {
  queryKey: readonly unknown[]
  queryFn: (context?: { signal?: AbortSignal }) => Promise<T>
} {
  // A signal belongs to one request, so it can't be part of what identifies the data.
  const { signal: own, ...keyed } = (input ?? {}) as { signal?: AbortSignal }
  return {
    queryKey: ["hyper", leaf.method, leaf.path, keyed],
    queryFn: (context) => {
      const signal = own ?? context?.signal
      return leaf({ ...keyed, ...(signal && { signal }) } as I)
    },
  }
}

export function mutationOptions<I, T>(
  leaf: ClientMethod<I, T>,
): { mutationFn: (...args: undefined extends I ? [input?: I] : [input: I]) => Promise<T> } {
  return { mutationFn: (...args) => leaf(args[0] as I) }
}
