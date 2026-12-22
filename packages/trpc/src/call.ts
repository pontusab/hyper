import type { TrpcRouterLike } from "./types.ts"

export type ProcedureLike = { _def?: { type?: string } }

export function proceduresOf(router: TrpcRouterLike): Record<string, ProcedureLike> {
  return (
    (router as { _def?: { procedures?: Record<string, ProcedureLike> } })._def?.procedures ?? {}
  )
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

/** HTTP status for a tRPC error code, or `undefined` for internal and non-tRPC errors. */
export function statusOf(error: unknown): number | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === "string" ? STATUS[code] : undefined
}
