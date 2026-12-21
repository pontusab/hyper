import { ok } from "@hyper/core"
import { hyperEffect } from "@hyper/effect"
import { openapiHandlers } from "@hyper/openapi"
import { tasks } from "./routes/tasks.ts"
import { AppLive, TaskRepo } from "./services.ts"

export const api = hyperEffect({ trace: true })
  // Static zero-overhead shortcut (runs directly on Bun.serve's native fast path)
  .get("/health", "OK")
  // Direct generator handler
  .get("/stats", function* () {
    const repo = yield* TaskRepo
    return ok(yield* repo.stats())
  })
  // Mount modular `/tasks` sub-app — requirements & error tags flow bottom-up
  .use("/tasks", tasks)
  // Autocompletes `TaskNotFound` & `DuplicateTask` and types `e` automatically!
  .catchTags({
    TaskNotFound: (e) => ({
      status: 404,
      code: "task_not_found",
      message: `Task '${e.id}' was not found.`,
      why: "No task matches the supplied identifier.",
      fix: "List tasks via GET /tasks to find a valid id.",
    }),
    DuplicateTask: (e) => ({
      status: 409,
      code: "duplicate_task",
      message: `A task titled '${e.title}' already exists.`,
      why: "Task titles must be unique within a workspace.",
      fix: "Choose a distinct title or update the existing task.",
    }),
  })
  // Provide the root Layer — `.build()` / `.listen()` / `serveEffect()` fail to
  // compile if any service yielded by any route or sub-app is missing!
  .provide(AppLive)

/** OpenAPI 3.2 spec + Swagger UI projected automatically via Standard JSON Schema v1. */
const docs = openapiHandlers(api.build(), {
  title: "Hyper + Effect Task API",
  version: "1.0.0",
  openapiVersion: "3.2.0",
})

api.get("/openapi.json", ({ req }) => docs.spec(req)).get("/docs", ({ req }) => docs.docs(req))

// Bun auto-serve compatible (`bun --hot src/app.ts`)
export default api
