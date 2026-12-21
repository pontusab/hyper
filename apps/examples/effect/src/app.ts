import { Hyper, created } from "@hyper/core"
import { effectPlugin, effectSchemaConverter, effectSse, hyperEffect } from "@hyper/effect"
import { openapiHandlers } from "@hyper/openapi"
import { Effect, Stream } from "effect"
import { type DuplicateTask, ForbiddenAction, type TaskNotFound } from "./errors.ts"
import { requireAuth } from "./middleware.ts"
import { CreateTaskBody, ListTasksQuery, TaskParams, UpdateTaskBody } from "./schemas.ts"
import { AppLive, type AuthService, CurrentUser, TaskRepo } from "./services.ts"

/**
 * Modular authenticated sub-app — declares only the services it needs
 * (`AuthService | TaskRepo`) and inherits the parent app's `Layer` and
 * `.withLayer()` test overrides automatically when mounted.
 */
const authedTasks = hyperEffect<AuthService | TaskRepo>({ prefix: "/tasks" })
  .use(requireAuth)
  .post("/", { body: CreateTaskBody }, ({ body }) =>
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
  .patch("/:id", { params: TaskParams, body: UpdateTaskBody }, ({ params, body }) =>
    Effect.gen(function* () {
      const repo = yield* TaskRepo
      const user = yield* CurrentUser
      const existing = yield* repo.findById(params.id)
      if (existing.ownerId !== user.id && user.role !== "admin") {
        return yield* new ForbiddenAction({ role: user.role, action: "tasks.update" })
      }
      return yield* repo.update(params.id, body)
    }),
  )
  .delete("/:id", { params: TaskParams }, ({ params }) =>
    Effect.gen(function* () {
      const repo = yield* TaskRepo
      const user = yield* CurrentUser
      if (user.role !== "admin") {
        return yield* new ForbiddenAction({ role: user.role, action: "tasks.delete" })
      }
      return yield* repo.remove(params.id)
    }),
  )

/** Public + authenticated Task API backed by Effect v4 Layers. */
export const api = new Hyper()
  .use(effectPlugin({ layer: AppLive, trace: true }))
  .catchTags({
    TaskNotFound: (e: TaskNotFound) => ({
      status: 404,
      code: "task_not_found",
      message: `Task '${e.id}' was not found.`,
      why: "No task matches the supplied identifier.",
      fix: "List tasks via GET /tasks to find a valid id.",
    }),
    DuplicateTask: (e: DuplicateTask) => ({
      status: 409,
      code: "duplicate_task",
      message: `A task titled '${e.title}' already exists.`,
      why: "Task titles must be unique within a workspace.",
      fix: "Choose a distinct title or update the existing task.",
    }),
  })
  // Static zero-overhead shortcut (runs directly on Bun.serve's native fast path)
  .get("/health", "OK")
  // Direct Effect handler via Effect v4 `Context.Service.use(...)` (no wrapper!)
  .get(
    "/stats",
    TaskRepo.use((repo) => repo.stats()),
  )
  // Live SSE stream from scoped Effect PubSub (fiber auto-interrupts on disconnect)
  .get(
    "/tasks/events",
    TaskRepo.use((repo) =>
      effectSse(repo.events.pipe(Stream.map((ev) => ({ event: ev.type, data: ev })))),
    ),
  )
  // Effect Schema query validation + Effect.all structured concurrency
  .get("/tasks", { query: ListTasksQuery }, ({ query }) =>
    Effect.gen(function* () {
      const repo = yield* TaskRepo
      const [items, stats] = yield* Effect.all([repo.list(query), repo.stats()], {
        concurrency: "unbounded",
      })
      return { items, stats }
    }),
  )
  .get("/tasks/:id", { params: TaskParams }, ({ params }) =>
    TaskRepo.use((repo) => repo.findById(params.id)),
  )
  .use(authedTasks)

/** OpenAPI 3.1 spec + interactive docs projected directly from Effect Schemas. */
const docs = openapiHandlers(api.build(), {
  title: "Hyper + Effect Task API",
  version: "1.0.0",
  converters: [effectSchemaConverter],
})

api.get("/openapi.json", ({ req }) => docs.spec(req)).get("/docs", ({ req }) => docs.docs(req))

// Bun auto-serve compatible (`bun --hot src/app.ts`)
export default api
