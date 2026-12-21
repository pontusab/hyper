import { Schema } from "effect"

export const TaskPriority = Schema.Literals(["low", "medium", "high"])
export type TaskPriority = typeof TaskPriority.Type

export const TaskStatus = Schema.Literals(["open", "done"])
export type TaskStatus = typeof TaskStatus.Type

export const TaskSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.NonEmptyString,
  priority: TaskPriority,
  status: TaskStatus,
  ownerId: Schema.String,
  createdAt: Schema.String,
})
export type Task = typeof TaskSchema.Type

export const TaskParams = Schema.Struct({
  id: Schema.NonEmptyString,
})

export const ListTasksQuery = Schema.Struct({
  status: Schema.optionalKey(TaskStatus),
  priority: Schema.optionalKey(TaskPriority),
})

export const CreateTaskBody = Schema.Struct({
  title: Schema.NonEmptyString,
  priority: Schema.optionalKey(TaskPriority),
})

export const UpdateTaskBody = Schema.Struct({
  title: Schema.optionalKey(Schema.NonEmptyString),
  priority: Schema.optionalKey(TaskPriority),
  status: Schema.optionalKey(TaskStatus),
})

export type TaskEvent =
  | { readonly type: "task.created"; readonly task: Task }
  | { readonly type: "task.updated"; readonly task: Task }
  | { readonly type: "task.deleted"; readonly id: string }
