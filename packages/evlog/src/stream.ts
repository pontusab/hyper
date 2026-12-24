/**
 * Preserves AsyncLocalStorage logger scope across every chunk pull/cancel of a streaming Response.
 */

import type { AuditableLogger } from "evlog"
import { getLoggerStorage } from "./storage.ts"

export function bindStreamToLoggerStorage(response: Response, logger: AuditableLogger): Response {
  const source = response.body
  if (source === null || source.locked) return response

  const storage = getLoggerStorage().storage
  const reader = source.getReader()
  const wrapped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const result = await storage.run(logger, () => reader.read())
      if (result.done) {
        controller.close()
        return
      }
      controller.enqueue(result.value)
    },
    async cancel(reason) {
      await storage.run(logger, () => reader.cancel(reason))
    },
  })

  const headers = new Headers(response.headers)
  headers.delete("transfer-encoding")
  return new Response(wrapped, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
