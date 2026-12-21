import { TaggedHttpError } from "@hyper/effect"
import { Schema } from "effect"

/**
 * Pure domain errors using Effect v4's `Schema.TaggedError` — yieldable,
 * serializable, OpenAPI-projectable, and mapped at the HTTP edge via `.catchTags()`.
 */
export class TaskNotFound extends Schema.TaggedError<TaskNotFound>()("TaskNotFound", {
  id: Schema.String,
}) {}

export class DuplicateTask extends Schema.TaggedError<DuplicateTask>()("DuplicateTask", {
  title: Schema.String,
}) {}

/** Yieldable HTTP errors carrying structured `status`, `code`, `why`, and `fix`. */
export class Unauthorized extends TaggedHttpError("Unauthorized", {
  status: 401,
  code: "unauthorized",
  message: "Missing or invalid bearer token.",
  why: "This endpoint requires an authenticated caller.",
  fix: "Send an `Authorization: Bearer <token>` header.",
})<{ readonly reason?: string }> {}

export class ForbiddenAction extends TaggedHttpError("ForbiddenAction", {
  status: 403,
  code: "forbidden_action",
  message: (e) => `Role '${String(e.role)}' cannot perform '${String(e.action)}'.`,
  why: "Caller lacks the required permission for this operation.",
  fix: "Sign in with an admin token and try again.",
})<{
  readonly role: string
  readonly action: string
}> {}
