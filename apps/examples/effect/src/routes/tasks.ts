import { created, ok } from "@hyper/core"
import { effectSse, hyperEffect } from "@hyper/effect"
import { Effect, Stream } from "effect"
import { ForbiddenAction } from "../errors.ts"
import { requireAuth } from "../middleware.ts"
import { CreateTaskBody, ListTasksQuery, TaskParams, UpdateTaskBody } from "../schemas.ts"
import { type AuthService, CurrentUser, TaskRepo } from "../services.ts"

/**
 * Modular `/tasks` sub-app — declares only the services it needs
 * (`AuthService | TaskRepo`) and inherits the parent app's `Layer` and
 * `.withLayer()` test overrides when mounted via `.use("/tasks", tasks)`.
 */
export const tasks = hyperEffect<AuthService | TaskRepo>()
  .get(
    "/events",
    { meta: { name: "tasks.events", summary: "Stream live task events via SSE" } },
    TaskRepo.use((repo) =>
      effectSse(repo.events.pipe(Stream.map((ev) => ({ event: ev.type, data: ev })))),
    ),
  )
  .get(
    "/",
    {
      query: ListTasksQuery,
      meta: { name: "tasks.list", summary: "List tasks with workspace stats" },
    },
    ({ query }) =>
      Effect.gen(function* () {
        const repo = yield* TaskRepo
        const [items, stats] = yield* Effect.all([repo.list(query), repo.stats()], {
          concurrency: "unbounded",
        })
        return ok({ items, stats })
      }),
  )
  .get(
    "/:id",
    { params: TaskParams, meta: { name: "tasks.get", summary: "Get a task by ID" } },
    ({ params }) => TaskRepo.use((repo) => repo.findById(params.id).pipe(Effect.map(ok))),
  )
  .post(
    "/",
    {
      body: CreateTaskBody,
      use: [requireAuth],
      meta: { name: "tasks.create", summary: "Create a new task" },
    },
    ({ body }) =>
      Effect.gen(function* () {
        const repo = yield* TaskRepo
        const user = yield* CurrentUser
        const task = yield* repo.create({
          title: body.title,
          priority: body.priority,
          ownerId: user.id,
        })
        return created(task)
      }),
  )
  .patch(
    "/:id",
    {
      params: TaskParams,
      body: UpdateTaskBody,
      use: [requireAuth],
      meta: { name: "tasks.update", summary: "Update a task (owner or admin)" },
    },
    ({ params, body }) =>
      Effect.gen(function* () {
        const repo = yield* TaskRepo
        const user = yield* CurrentUser
        const existing = yield* repo.findById(params.id)
        if (existing.ownerId !== user.id && user.role !== "admin") {
          return yield* new ForbiddenAction({ role: user.role, action: "tasks.update" })
        }
        return ok(yield* repo.update(params.id, body))
      }),
  )
  .delete(
    "/:id",
    {
      params: TaskParams,
      use: [requireAuth],
      meta: { name: "tasks.delete", summary: "Delete a task (admin only)" },
    },
    ({ params }) =>
      Effect.gen(function* () {
        const repo = yield* TaskRepo
        const user = yield* CurrentUser
        if (user.role !== "admin") {
          return yield* new ForbiddenAction({ role: user.role, action: "tasks.delete" })
        }
        return ok(yield* repo.remove(params.id))
      }),
  )
