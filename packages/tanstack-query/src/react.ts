/**
 * `@hyper/tanstack-query/react` — Official `<HyperQueryProvider>`, `useHyper()`,
 * and `useHyperClient()` context factory for React 19 + `@tanstack/react-query`.
 */

import type { ExtractAppRoutes, RpcClient } from "@hyper/client"
import type { RouteMap } from "@hyper/core"
import {
  QueryClient,
  type QueryClientConfig,
  QueryClientContext,
  QueryClientProvider,
} from "@tanstack/react-query"
import {
  type ReactElement,
  type ReactNode,
  createContext,
  createElement,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react"
import { createHyperQuery } from "./query.ts"
import type { CreateHyperQueryOptions, HyperQueryClient } from "./types.ts"

/** Props accepted by `<HyperQueryProvider>`. */
export interface HyperQueryProviderProps<
  App,
  Routes extends RouteMap = ExtractAppRoutes<App>,
> extends CreateHyperQueryOptions {
  /** Pre-built `createHyperQuery<App>()` instance (overrides `baseUrl`, `headers`, `fetch`, `transport`). */
  readonly hyper?: HyperQueryClient<App, Routes>
  /**
   * Optional TanStack `QueryClient`.
   * - If provided, wraps children in `<QueryClientProvider client={queryClient}>`.
   * - If omitted and an ancestor `<QueryClientProvider>` exists, reuses it automatically.
   * - If omitted and no ancestor exists, lazily creates a per-mount `QueryClient` and provides it.
   */
  readonly queryClient?: QueryClient
  /** Default config passed to `new QueryClient(...)` when `<HyperQueryProvider>` creates one. */
  readonly queryClientConfig?: QueryClientConfig
  readonly children?: ReactNode
}

/** Return shape of `createHyperQueryContext<App>()`. */
export interface HyperQueryReactContext<App, Routes extends RouteMap = ExtractAppRoutes<App>> {
  /** Official provider component supplying the typed Hyper query client (and `QueryClientProvider` when needed). */
  readonly HyperQueryProvider: (props: HyperQueryProviderProps<App, Routes>) => ReactElement
  /** Access the typed `HyperQueryClient<App>` from the nearest `<HyperQueryProvider>`. */
  readonly useHyper: () => HyperQueryClient<App, Routes>
  /** Access the underlying typed `@hyper/client` RPC client from the nearest `<HyperQueryProvider>`. */
  readonly useHyperClient: () => RpcClient<App, true>
}

/**
 * Create a typed `<HyperQueryProvider>`, `useHyper()`, and `useHyperClient()` bound
 * to your server's `typeof app` (type-only — zero server code bundled into the browser).
 *
 * ```tsx
 * import { createHyperQueryContext } from "@hyper/tanstack-query/react"
 * import type { App } from "../app.ts"
 *
 * export const { HyperQueryProvider, useHyper, useHyperClient } =
 *   createHyperQueryContext<App>()
 * ```
 */
export function createHyperQueryContext<
  App,
  Routes extends RouteMap = ExtractAppRoutes<App>,
>(): HyperQueryReactContext<App, Routes> {
  const HyperContext = createContext<HyperQueryClient<App, Routes> | null>(null)

  function HyperQueryProvider(props: HyperQueryProviderProps<App, Routes>): ReactElement {
    const {
      hyper: explicitHyper,
      queryClient: explicitQueryClient,
      queryClientConfig,
      baseUrl,
      headers,
      fetch: customFetch,
      transport,
      keyPrefix,
      children,
    } = props

    // Keep latest callback props in refs so inline `headers={() => ...}` never churns context identity.
    const headersRef = useRef(headers)
    headersRef.current = headers
    const fetchRef = useRef(customFetch)
    fetchRef.current = customFetch

    const hasHeaders = headers !== undefined
    const hasFetch = customFetch !== undefined

    const hyperValue = useMemo<HyperQueryClient<App, Routes>>(() => {
      if (explicitHyper) return explicitHyper
      const dynamicHeaders = hasHeaders
        ? () => {
            const current = headersRef.current
            if (!current) return {}
            return typeof current === "function" ? current() : current
          }
        : undefined
      const dynamicFetch = hasFetch
        ? (...args: Parameters<NonNullable<CreateHyperQueryOptions["fetch"]>>) => {
            const fn = fetchRef.current ?? globalThis.fetch
            return fn(...args)
          }
        : undefined

      return createHyperQuery<App, Routes>({
        ...(baseUrl !== undefined && { baseUrl }),
        ...(dynamicHeaders !== undefined && { headers: dynamicHeaders }),
        ...(dynamicFetch !== undefined && { fetch: dynamicFetch }),
        ...(transport !== undefined && { transport }),
        ...(keyPrefix !== undefined && { keyPrefix }),
      })
    }, [explicitHyper, baseUrl, transport, keyPrefix, hasHeaders, hasFetch])

    const parentQueryClient = useContext(QueryClientContext)
    const [ownedQueryClient] = useState<QueryClient | undefined>(() =>
      explicitQueryClient || parentQueryClient ? undefined : new QueryClient(queryClientConfig),
    )

    const inner = createElement(HyperContext.Provider, { value: hyperValue }, children)
    const clientToProvide = explicitQueryClient ?? ownedQueryClient
    if (clientToProvide) {
      return createElement(QueryClientProvider, { client: clientToProvide }, inner)
    }
    return inner
  }

  function useHyper(): HyperQueryClient<App, Routes> {
    const value = useContext(HyperContext)
    if (!value) {
      throw new Error(
        "hyper: useHyper() must be called inside <HyperQueryProvider>. Wrap your app root in <HyperQueryProvider> from createHyperQueryContext<App>().",
      )
    }
    return value
  }

  function useHyperClient(): RpcClient<App, true> {
    return useHyper().client
  }

  return {
    HyperQueryProvider,
    useHyper,
    useHyperClient,
  }
}
