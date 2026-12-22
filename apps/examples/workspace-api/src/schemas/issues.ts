import * as v from "valibot"
import { CursorPaginationQuery, Id, Limit } from "./common.ts"

export const IssueStatusSchema = v.picklist(["open", "in_progress", "done", "canceled"])
export const IssuePrioritySchema = v.picklist(["low", "medium", "high", "urgent"])

const Title = v.pipe(v.string(), v.trim(), v.minLength(3), v.maxLength(200))
const Description = v.pipe(v.string(), v.trim(), v.maxLength(10_000))
const Label = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(32))
const Labels = v.pipe(v.array(Label), v.maxLength(10))

export const ListIssuesQuery = v.object({
  ...CursorPaginationQuery.entries,
  status: v.optional(IssueStatusSchema),
  priority: v.optional(IssuePrioritySchema),
  assigneeId: v.optional(Id),
  label: v.optional(Id),
  search: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200))),
})

export const CreateIssueBody = v.object({
  title: Title,
  description: v.optional(Description, ""),
  priority: v.optional(IssuePrioritySchema, "medium"),
  labels: v.optional(Labels, []),
  assigneeId: v.optional(v.nullable(Id), null),
})

export const UpdateIssueBody = v.pipe(
  v.object({
    title: v.optional(Title),
    description: v.optional(Description),
    status: v.optional(IssueStatusSchema),
    priority: v.optional(IssuePrioritySchema),
    labels: v.optional(Labels),
    assigneeId: v.optional(v.nullable(Id)),
  }),
  v.check((body) => Object.keys(body).length > 0, "Provide at least one field to update"),
)

export const CreateCommentBody = v.object({
  body: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(4000)),
})

export const ActivityQuery = v.object({
  projectId: v.optional(Id),
  limit: v.optional(Limit, 25),
})
