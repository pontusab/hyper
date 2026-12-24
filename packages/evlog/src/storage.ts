/**
 * Lazy AsyncLocalStorage logger scope, request-ID resolution, and evlog framework integration.
 */

import {
  type AppContext,
  generateRequestId,
  getRequestId,
  isSafeRequestId,
  requestPathname,
  resolveRequestId,
} from "@hyper/core"
import type { AuditableLogger, ForkableLogger } from "evlog"
import { defineFrameworkIntegration } from "evlog/toolkit"
import { createLoggerStorage } from "evlog/toolkit/storage"

export const REQUEST_ID_HEADER = "x-request-id"

export interface ExtractCtx {
  readonly req: Request
  readonly ctx: AppContext | undefined
  readonly honorRequestId: boolean
}

type LoggerStorage = ReturnType<typeof createLoggerStorage>
type HyperIntegration = ReturnType<typeof defineFrameworkIntegration<ExtractCtx>>

let loggerStorageCache: LoggerStorage | null = null
let integrationCache: HyperIntegration | null = null

export function getLoggerStorage(): LoggerStorage {
  return (loggerStorageCache ??= createLoggerStorage(
    "plugin context. Make sure .use(evlog()) is registered on your Hyper app.",
    "evlog:hyper",
  ))
}

export function pickRequestId(
  req: Request,
  ctx: AppContext | undefined,
  honorIncoming: boolean,
): string {
  const fromCtx = getRequestId(ctx)
  if (!honorIncoming) {
    return fromCtx !== undefined && isSafeRequestId(fromCtx) ? fromCtx : generateRequestId()
  }
  if (fromCtx !== undefined && isSafeRequestId(fromCtx)) {
    const incoming = req.headers.get(REQUEST_ID_HEADER)
    return incoming !== null && isSafeRequestId(incoming) ? incoming : fromCtx
  }
  return resolveRequestId(req)
}

export function getIntegration(): HyperIntegration {
  return (integrationCache ??= defineFrameworkIntegration<ExtractCtx>({
    name: "hyper",
    extractRequest: ({ req, ctx, honorRequestId }) => ({
      method: req.method,
      path: requestPathname(req),
      headers: req.headers,
      requestId: pickRequestId(req, ctx, honorRequestId),
    }),
    attachLogger: ({ ctx }: ExtractCtx, logger: ForkableLogger) => {
      if (ctx !== undefined) {
        ;(ctx as unknown as { log: ForkableLogger }).log = logger
      }
    },
    storage: getLoggerStorage().storage,
  }))
}

/**
 * Get the active request-scoped evlog logger from anywhere in the call stack
 * (services, repositories, middleware) without threading `ctx` through every
 * function. Throws when called outside an active `@hyper/evlog` request.
 *
 * Inside route handlers, `ctx.log` returns the same `ForkableLogger`.
 */
export function useLogger<T extends object = Record<string, unknown>>(): AuditableLogger<T> {
  return getLoggerStorage().useLogger<T>()
}

/**
 * Non-throwing twin of {@link useLogger}. Returns the active request logger
 * or `undefined` when called outside an active `@hyper/evlog` request.
 */
export function getLogger<T extends object = Record<string, unknown>>():
  AuditableLogger<T> | undefined {
  return getLoggerStorage().getLogger<T>()
}
