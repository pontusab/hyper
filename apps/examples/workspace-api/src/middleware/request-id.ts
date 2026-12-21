import type { HyperPlugin } from "@hyper/core"

/**
 * Echoes `x-request-id` onto every HTTP response so clients and logs can
 * correlate failures end-to-end.
 */
export function requestIdPlugin(): HyperPlugin {
  return {
    name: "workspace-request-id",
    request: {
      after({ ctx, res }) {
        if (ctx.requestId) {
          res.headers.set("x-request-id", ctx.requestId)
        }
      },
    },
  }
}
