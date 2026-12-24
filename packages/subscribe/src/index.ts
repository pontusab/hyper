/**
 * @hyper/subscribe — `route.subscribe()` primitive.
 *
 * A single subscription definition projects to:
 *   - HTTP: Server-Sent Events on GET <path>
 *   - MCP:  resource notifications (via resources/subscribe)
 *   - tRPC: subscription procedure
 *
 * The user writes an async generator producing events; we serialize to
 * each protocol. This v0 ships the HTTP→SSE projection; the MCP + tRPC
 * adapters read the same iterator factory so the shape stays uniform.
 */

import { route, sse } from "@hyper/core"
import type { RouteMeta, SseEvent, TypedRoute } from "@hyper/core"

export interface SubscribeEvent<T = unknown> {
  readonly event?: string
  readonly data: T
  readonly id?: string
  /** How long the browser waits before reconnecting, in milliseconds. */
  readonly retry?: number
}

export type SubscribeHandler<T> = (args: {
  req: Request
  signal: AbortSignal
  /** The `id` of the last event the client got, when it reconnects. */
  lastEventId: string | null
}) => AsyncIterable<SubscribeEvent<T>>

export interface SubscribeOptions {
  readonly name?: string
  readonly description?: string
  readonly meta?: RouteMeta
  /** How often to send a keep-alive comment while idle. `0` turns it off. Default: 5000. */
  readonly keepAliveMs?: number
}

function lastEventId(req: Request): string | null {
  return req.headers.get("last-event-id") || null
}

/**
 * Build a subscription route. Returns a `CallableRoute` so callers can
 * call it in tests or via MCP/tRPC without a server.
 */
export function subscribe<T>(
  path: string,
  handler: SubscribeHandler<T>,
  opts: SubscribeOptions = {},
): TypedRoute {
  const meta: RouteMeta = {
    ...(opts.name && { name: opts.name }),
    ...(opts.description && { description: opts.description }),
    ...(opts.meta ?? {}),
    subscription: true,
  }
  return route
    .get(path)
    .meta(meta)
    .handle(async (c) => {
      const controller = new AbortController()
      const signal = AbortSignal.any([c.req.signal, controller.signal])
      const events = handler({ req: c.req, signal, lastEventId: lastEventId(c.req) })[
        Symbol.asyncIterator
      ]()
      const source: AsyncIterableIterator<SseEvent> = {
        [Symbol.asyncIterator]: () => source,
        async next() {
          const step = await events.next()
          if (step.done) return { done: true, value: undefined }
          const { data, event, id, retry } = step.value
          return {
            done: false,
            value: {
              data: typeof data === "string" ? data : (JSON.stringify(data) ?? "null"),
              ...(event && { event }),
              ...(id && { id }),
              ...(retry !== undefined && { retry }),
            },
          }
        },
        // Abort first: a generator waiting on the signal can't return until it fires.
        async return() {
          controller.abort()
          await events.return?.()
          return { done: true, value: undefined }
        },
      }
      return sse(source, opts.keepAliveMs !== undefined ? { keepAliveMs: opts.keepAliveMs } : {})
    }) as unknown as TypedRoute
}

/**
 * Collect a finite number of events from a subscription — useful for
 * MCP `resources/read` snapshots and for tests.
 */
export async function collect<T>(
  handler: SubscribeHandler<T>,
  n: number,
  req: Request = new Request("http://local/"),
): Promise<readonly SubscribeEvent<T>[]> {
  const out: SubscribeEvent<T>[] = []
  if (n <= 0) return out
  const ctrl = new AbortController()
  try {
    for await (const ev of handler({ req, signal: ctrl.signal, lastEventId: lastEventId(req) })) {
      out.push(ev)
      if (out.length >= n) {
        ctrl.abort()
        break
      }
    }
  } finally {
    ctrl.abort()
  }
  return out
}
