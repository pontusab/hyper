import { ok } from "@hyper/core"
import { hyperEffect } from "@hyper/effect"
import { openapiHandlers } from "@hyper/openapi"
import { tasks } from "./routes/tasks.ts"
import { AppLive, TaskRepo } from "./services.ts"

export const api = hyperEffect({ trace: true })
  .get("/health", "OK")
  .get("/stats", function* () {
    const repo = yield* TaskRepo
    return ok(yield* repo.stats())
  })
  .use("/tasks", tasks)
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
  .provide(AppLive)

const docs = openapiHandlers(api.build(), {
  title: "Hyper + Effect Task API",
  version: "1.0.0",
  openapiVersion: "3.2.0",
})

api.get("/openapi.json", ({ req }) => docs.spec(req)).get("/docs", ({ req }) => docs.docs(req))

export default api
