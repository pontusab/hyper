/**
 * Client-side types.
 */

/** Standard HTTP 4xx/5xx error status codes for discriminated `StatusResult` narrowing. */
export type HttpErrorStatus =
  | 400
  | 401
  | 402
  | 403
  | 404
  | 405
  | 406
  | 407
  | 408
  | 409
  | 410
  | 411
  | 412
  | 413
  | 414
  | 415
  | 416
  | 417
  | 418
  | 421
  | 422
  | 423
  | 424
  | 425
  | 426
  | 428
  | 429
  | 431
  | 451
  | 500
  | 501
  | 502
  | 503
  | 504
  | 505
  | 506
  | 507
  | 508
  | 510
  | 511

/** Transport adapter — can swap fetch for something else (MessagePack, etc). */
export interface Transport {
  readonly request: (input: TransportRequest) => Promise<TransportResponse>
  /**
   * Raw streaming response hook used by typed SSE routes and `sendTransportCall`.
   * Note: when present, `sendTransportCall` invokes `stream()` directly (using `decode()`
   * for non-SSE responses), so wrappers overriding `request` should also wrap or omit `stream`.
   */
  readonly stream?: (input: TransportRequest) => Promise<Response>
  /** Response decoder paired with `stream()` for non-SSE responses. */
  readonly decode?: (res: Response) => Promise<unknown>
  /** Resolve a route path (plus query string) to a `ws:` / `wss:` URL for typed WebSockets. */
  readonly wsUrl?: (path: string) => string
  /** Optional custom `WebSocket` constructor (testing or non-global runtimes). */
  readonly WebSocket?: typeof WebSocket
}

export interface TransportRequest {
  readonly method: string
  readonly url: string
  readonly headers?: Record<string, string>
  readonly body?: unknown
  readonly signal?: AbortSignal
}

export interface TransportResponse {
  readonly status: number
  readonly data: unknown
  readonly headers: Headers
}

/** Standard error shape emitted by Hyper's HTTP layer. */
export interface HyperRpcError {
  readonly status: number
  readonly code: string
  readonly message: string
  readonly why?: string
  readonly fix?: string
  readonly details?: unknown
}

/** Result union for `resultTypes: true`, `.throws()`, and `.errors()`. */
export type Result<T, E = HyperRpcError, S extends number = number> =
  | { readonly ok: true; readonly status: S; readonly data: T }
  | { readonly ok: false; readonly status: number; readonly error: E }
