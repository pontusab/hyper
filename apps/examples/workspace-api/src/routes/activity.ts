import { Hyper, ok, sse } from "@hyper/core"
import "../context.ts"
import type { ActivityEvent } from "../db/schema.ts"
import { assertProjectMember, getAuthUser } from "../middleware/auth.ts"
import { ActivityQuery } from "../schemas/issues.ts"

/**
 * `/api/v1/activity` routes — recent audit feed and real-time SSE stream.
 *
 * Mounted beneath the authenticated `/api/v1` sub-app in `src/app.ts`.
 */
export function createActivityRoutes() {
  return new Hyper()
    .get(
      "/",
      {
        query: ActivityQuery,
        meta: {
          name: "activity.list",
          summary: "Fetch recent workspace or project activity events",
          tags: ["Activity"],
        },
      },
      ({ query, ctx }) => {
        const user = getAuthUser(ctx)
        if (query.projectId) {
          assertProjectMember(ctx, query.projectId)
          return ok({ items: ctx.store.recentActivity(query.limit, query.projectId) })
        }

        const accessibleIds = new Set(
          ctx.store.listProjectsForUser(user.id, user.role, true).map((p) => p.id),
        )
        const items = ctx.store
          .recentActivity(query.limit * 2)
          .filter((ev) => user.role === "admin" || accessibleIds.has(ev.projectId))
          .slice(0, query.limit)

        return ok({ items })
      },
    )
    .get(
      "/stream",
      {
        query: ActivityQuery,
        meta: {
          name: "activity.stream",
          summary: "Stream live workspace activity via Server-Sent Events",
          tags: ["Activity"],
        },
      },
      ({ query, ctx, req }) => {
        const user = getAuthUser(ctx)
        if (query.projectId) {
          assertProjectMember(ctx, query.projectId)
        }

        const accessibleIds = new Set(
          ctx.store.listProjectsForUser(user.id, user.role, true).map((p) => p.id),
        )

        const queue: ActivityEvent[] = []
        let notify: (() => void) | null = null
        let closed = false

        const unsubscribe = ctx.store.subscribeActivity((ev) => {
          if (query.projectId && ev.projectId !== query.projectId) return
          if (user.role !== "admin" && !accessibleIds.has(ev.projectId)) return
          queue.push(ev)
          notify?.()
          notify = null
        })

        const close = () => {
          closed = true
          unsubscribe()
          notify?.()
          notify = null
        }

        req.signal.addEventListener("abort", close, { once: true })

        async function* events(): AsyncGenerator<{ id: string; event: string; data: string }> {
          try {
            // Replay a snapshot of the most recent events immediately on connect.
            const snapshot = ctx.store
              .recentActivity(Math.min(query.limit, 10), query.projectId)
              .filter((ev) => user.role === "admin" || accessibleIds.has(ev.projectId))
              .reverse()

            for (const ev of snapshot) {
              yield { id: ev.id, event: ev.type, data: JSON.stringify(ev) }
            }

            while (!closed) {
              if (queue.length === 0) {
                await new Promise<void>((resolve) => {
                  notify = resolve
                })
                continue
              }
              const ev = queue.shift()
              if (ev) {
                yield { id: ev.id, event: ev.type, data: JSON.stringify(ev) }
              }
            }
          } finally {
            close()
          }
        }

        return sse(events())
      },
    )
}
