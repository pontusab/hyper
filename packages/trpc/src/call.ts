/** Shared helpers for invoking tRPC procedures and mapping tRPC errors to safe HTTP responses. */

import type { TrpcRouterLike } from "./types.ts"

export type ProcedureLike = { readonly _def?: { readonly type?: string } }

export function proceduresOf(router: TrpcRouterLike): Record<string, ProcedureLike> {
  return (router._def?.procedures ?? {}) as Record<string, ProcedureLike>
}

/** Call a procedure the way tRPC v11's own adapters do: input is read through `getRawInput`. */
export function callProcedure(
  proc: ProcedureLike,
  args: { path: string; type: string; input: unknown; ctx: unknown; signal: AbortSignal },
): Promise<unknown> {
  const { input } = args
  const callable = proc as unknown as (opts: Record<string, unknown>) => Promise<unknown>
  return callable({ ...args, rawInput: input, getRawInput: async () => input, batchIndex: 0 })
}

/** Same mapping as `getHTTPStatusCodeFromError` in @trpc/server. */
const STATUS: Readonly<Record<string, number>> = {
  PARSE_ERROR: 400,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  PAYMENT_REQUIRED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_SUPPORTED: 405,
  TIMEOUT: 408,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  UNPROCESSABLE_CONTENT: 422,
  PRECONDITION_REQUIRED: 428,
  TOO_MANY_REQUESTS: 429,
  CLIENT_CLOSED_REQUEST: 499,
  NOT_IMPLEMENTED: 501,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
}

const SAFE_5XX_MESSAGES: Readonly<Record<string, string>> = {
  NOT_IMPLEMENTED: "Not implemented",
  BAD_GATEWAY: "Bad gateway",
  SERVICE_UNAVAILABLE: "Service unavailable",
  GATEWAY_TIMEOUT: "Gateway timeout",
}

export interface MappedTrpcError {
  readonly status: number
  readonly code: string
  readonly message: string
  readonly isServerError: boolean
}

/**
 * Map a genuine `TRPCError` to a client-safe HTTP status, code, and message.
 * Non-`TRPCError` throws (and `INTERNAL_SERVER_ERROR`) return `undefined`, and
 * 5xx `TRPCError` messages are replaced with static descriptions so internal
 * details are never sent to clients.
 */
export function mapTrpcError(error: unknown): MappedTrpcError | undefined {
  if (!(error instanceof Error) || error.name !== "TRPCError") return undefined
  const code = (error as { code?: unknown }).code
  if (typeof code !== "string" || !Object.hasOwn(STATUS, code)) return undefined
  const status = STATUS[code]!
  if (status >= 500) {
    return {
      status,
      code,
      message: SAFE_5XX_MESSAGES[code] ?? "Internal server error",
      isServerError: true,
    }
  }
  const message =
    typeof error.message === "string" && error.message.length > 0 ? error.message : code
  return { status, code, message, isServerError: false }
}

/** HTTP status for a genuine `TRPCError` code, or `undefined` for internal and non-tRPC errors. */
export function statusOf(error: unknown): number | undefined {
  return mapTrpcError(error)?.status
}
