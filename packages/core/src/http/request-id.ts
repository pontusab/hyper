/**
 * Safe `X-Request-Id` validation, generation, and WeakMap-backed context binding.
 *
 * Keeps request IDs out of enumerable underscore properties on `ctx` while letting
 * observability packages (`@hyper/log`, `@hyper/evlog`, `@hyper/sentry`,
 * `@hyper/context-storage`) share one ID cleanly.
 */

import { generateRequestId as platformGenerateRequestId } from "@hyper/core/platform"

let requestIds: WeakMap<object, string> | null = null

const MAX_REQUEST_ID_LENGTH = 128

/** True when `value` is a safe printable-ASCII request ID (1..128 chars, no control chars or quotes). */
export function isSafeRequestId(value: string): boolean {
  if (value.length === 0 || value.length > MAX_REQUEST_ID_LENGTH) return false
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    if (c <= 0x20 || c >= 0x7f || c === 0x22 || c === 0x27 || c === 0x5c) return false
  }
  return true
}

/** Generate a sortable UUIDv7 on Bun or RFC 4122 UUIDv4 on Web Standards runtimes. */
export function generateRequestId(): string {
  return platformGenerateRequestId()
}

/** Return the validated incoming `X-Request-Id` header or generate a fresh ID. */
export function resolveRequestId(req: Request, headerName = "x-request-id"): string {
  const incoming = req.headers.get(headerName)
  return incoming !== null && isSafeRequestId(incoming) ? incoming : generateRequestId()
}

/** Associate a request ID with `ctx` without mutating enumerable properties on `ctx`. */
export function setRequestId(ctx: object, id: string): void {
  ;(requestIds ??= new WeakMap()).set(ctx, id)
}

/** Read the request ID associated with `ctx` (checking `setRequestId()` first, then `ctx.requestId`). */
export function getRequestId(ctx: unknown): string | undefined {
  if (typeof ctx !== "object" || ctx === null) return undefined
  const stored = requestIds?.get(ctx)
  if (stored !== undefined) return stored
  const explicit = (ctx as { requestId?: unknown }).requestId
  return typeof explicit === "string" && explicit.length > 0 ? explicit : undefined
}
