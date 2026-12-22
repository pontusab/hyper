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

type InputOf<L> = L extends (input: infer I) => unknown ? I : never
type OutputOf<L> = L extends (...args: never[]) => Promise<infer T> ? T : never
type AnyMethod = ClientMethod<never, unknown>

export function queryOptions<L extends AnyMethod, T = OutputOf<L>>(
  leaf: L,
  ...[input]: undefined extends InputOf<L> ? [input?: InputOf<L>] : [input: InputOf<L>]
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
      return leaf({ ...keyed, ...(signal && { signal }) } as never) as Promise<T>
    },
  }
}

export function mutationOptions<L extends AnyMethod, T = OutputOf<L>>(
  leaf: L,
): { mutationFn: (input: InputOf<L>) => Promise<T> } {
  return { mutationFn: (input) => leaf(input as never) as Promise<T> }
}
