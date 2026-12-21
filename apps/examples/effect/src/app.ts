import { Hyper, ok } from "@hyper/core"
import { effectPlugin, effectSchemaConverter } from "@hyper/effect"
import { openapiHandlers } from "@hyper/openapi"
import { Effect } from "effect"
import type { DuplicateTask, TaskNotFound } from "./errors.ts"
import { tasks } from "./routes/tasks.ts"
import { AppLive, TaskRepo } from "./services.ts"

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
  // Direct Effect handler via Effect v4 `Context.Service.use(...)`
  .get(
    "/stats",
    TaskRepo.use((repo) => repo.stats().pipe(Effect.map(ok))),
  )
  // Modular sub-app mounted under /tasks
  .use("/tasks", tasks)

/** OpenAPI 3.1 spec + interactive docs projected directly from Effect Schemas. */
const docs = openapiHandlers(api.build(), {
  title: "Hyper + Effect Task API",
  version: "1.0.0",
  converters: [effectSchemaConverter],
})

api.get("/openapi.json", ({ req }) => docs.spec(req)).get("/docs", ({ req }) => docs.docs(req))

// Bun auto-serve compatible (`bun --hot src/app.ts`)
export default api
