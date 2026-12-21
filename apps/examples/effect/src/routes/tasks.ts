import { created, ok } from "@hyper/core"
import { effectSse, hyperEffect } from "@hyper/effect"
import { Effect, Stream } from "effect"
import { ForbiddenAction } from "../errors.ts"
import { requireAuth } from "../middleware.ts"
import { CreateTaskBody, ListTasksQuery, TaskParams, UpdateTaskBody } from "../schemas.ts"
import { CurrentUser, TaskRepo } from "../services.ts"

/**
 * Modular `/tasks` sub-app — zero manual service or error annotations!
 *
 * Services (`TaskRepo | AuthService`) and typed errors (`TaskNotFound |
 * DuplicateTask | Unauthorized | ForbiddenAction`) are inferred bottom-up and
 * verified when mounted into the root app.
 */
export const tasks = hyperEffect()
  .get(
    "/events",
    { meta: { name: "tasks.events", summary: "Stream live task events via SSE" } },
    function* () {
      const repo = yield* TaskRepo
      return yield* effectSse(repo.events.pipe(Stream.map((ev) => ({ event: ev.type, data: ev }))))
    },
  )
  .get(
    "/",
    {
      query: ListTasksQuery,
      meta: { name: "tasks.list", summary: "List tasks with workspace stats" },
    },
    function* ({ query }) {
      const repo = yield* TaskRepo
      const [items, stats] = yield* Effect.all([repo.list(query), repo.stats()], {
        concurrency: "unbounded",
      })
      return ok({ items, stats })
    },
  )
  .get(
    "/:id",
    { params: TaskParams, meta: { name: "tasks.get", summary: "Get a task by ID" } },
    function* ({ params }) {
      const repo = yield* TaskRepo
      return ok(yield* repo.findById(params.id))
    },
  )
  // Everything registered below requires auth and has `CurrentUser` provided & typed!
  .use(requireAuth)
  .post(
    "/",
    { body: CreateTaskBody, meta: { name: "tasks.create", summary: "Create a new task" } },
    function* ({ body }) {
      const repo = yield* TaskRepo
      const user = yield* CurrentUser
      const task = yield* repo.create({
        title: body.title,
        priority: body.priority,
        ownerId: user.id,
      })
      return created(task)
    },
  )
  .patch(
    "/:id",
    {
      params: TaskParams,
      body: UpdateTaskBody,
      meta: { name: "tasks.update", summary: "Update a task (owner or admin)" },
    },
    function* ({ params, body }) {
      const repo = yield* TaskRepo
      const user = yield* CurrentUser
      const existing = yield* repo.findById(params.id)
      if (existing.ownerId !== user.id && user.role !== "admin") {
        return yield* new ForbiddenAction({ role: user.role, action: "tasks.update" })
      }
      return ok(yield* repo.update(params.id, body))
    },
  )
  .delete(
    "/:id",
    { params: TaskParams, meta: { name: "tasks.delete", summary: "Delete a task (admin only)" } },
    function* ({ params }) {
      const repo = yield* TaskRepo
      const user = yield* CurrentUser
      if (user.role !== "admin") {
        return yield* new ForbiddenAction({ role: user.role, action: "tasks.delete" })
      }
      return ok(yield* repo.remove(params.id))
    },
  )
