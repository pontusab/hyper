/**
 * Isomorphic Hyper RPC client for SSR meta-frameworks (Next.js App Router,
 * TanStack Start, React Router v7): executes in-process via `app.fetch` on the
 * server (zero network hop) and over HTTP in the browser.
 */

import {
  type FetchLike,
  type FetchTransportConfig,
  type RpcClient,
  createRpcClient,
  fetchTransport,
} from "@hyper/client"
import type { AppLike, HyperApp } from "@hyper/core"

export interface IsomorphicClientOptions<ResultMode extends boolean = false> {
  /**
   * Local Hyper server instance used for zero-HTTP in-process calls when running on
   * the server (`typeof window === "undefined"`). Leave `undefined` in browser bundles.
   */
  readonly app?: AppLike
  /**
   * Base URL used in the browser (default: `""` for same-origin requests) or when
   * calling a remote server. In-process server calls default to `"http://hyper.local"`.
   */
  readonly baseUrl?: string
  /** Static or per-request headers attached to outgoing requests (explicit opt-in for SSR). */
  readonly headers?: FetchTransportConfig["headers"]
  /** Custom `fetch` implementation used when not dispatching in-process to `app`. */
  readonly fetch?: FetchLike
  /** Return discriminated `Result` unions instead of throwing `HyperRpcError`. */
  readonly resultTypes?: ResultMode
}

const INTERNAL_SSR_BASE_URL = "http://hyper.local"

function resolveAppLike(target: AppLike): HyperApp {
  return "build" in target ? target.build() : target
}

/**
 * Create a typed Hyper RPC client that dispatches directly to `app.fetch` on the
 * server (no TCP/HTTP round-trip) and uses `fetch` in the browser.
 */
export function createIsomorphicClient<App, ResultMode extends boolean = false>(
  opts: IsomorphicClientOptions<ResultMode> = {},
): RpcClient<App, ResultMode> {
  const isServer = typeof window === "undefined"
  if (isServer && opts.app !== undefined) {
    const built = resolveAppLike(opts.app)
    const inProcessFetch: FetchLike = (input, init) => {
      const req =
        input instanceof Request
          ? init
            ? new Request(input, init)
            : input
          : new Request(input, init)
      return Promise.resolve(built.fetch(req))
    }
    const transport = fetchTransport({
      baseUrl:
        opts.baseUrl && opts.baseUrl.startsWith("http") ? opts.baseUrl : INTERNAL_SSR_BASE_URL,
      fetch: inProcessFetch,
      ...(opts.headers !== undefined && { headers: opts.headers }),
    })
    return (
      opts.resultTypes === true
        ? createRpcClient<App>(transport, { resultTypes: true })
        : createRpcClient<App>(transport)
    ) as RpcClient<App, ResultMode>
  }

  const transport = fetchTransport({
    baseUrl: opts.baseUrl ?? "",
    ...(opts.fetch !== undefined && { fetch: opts.fetch }),
    ...(opts.headers !== undefined && { headers: opts.headers }),
  })
  return (
    opts.resultTypes === true
      ? createRpcClient<App>(transport, { resultTypes: true })
      : createRpcClient<App>(transport)
  ) as RpcClient<App, ResultMode>
}
