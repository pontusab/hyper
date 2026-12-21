import { z } from "zod"
import { CursorPaginationQuery } from "./common.ts"

export const IssueStatusSchema = z.enum(["open", "in_progress", "done", "canceled"])
export const IssuePrioritySchema = z.enum(["low", "medium", "high", "urgent"])

export const ListIssuesQuery = CursorPaginationQuery.extend({
  status: IssueStatusSchema.optional(),
  priority: IssuePrioritySchema.optional(),
  assigneeId: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
  search: z.string().trim().min(1).max(200).optional(),
})

export const CreateIssueBody = z.object({
  title: z.string().trim().min(3).max(200),
  description: z.string().trim().max(10_000).default(""),
  priority: IssuePrioritySchema.default("medium"),
  labels: z.array(z.string().trim().min(1).max(32)).max(10).default([]),
  assigneeId: z.string().min(1).nullable().default(null),
})

export const UpdateIssueBody = z
  .object({
    title: z.string().trim().min(3).max(200).optional(),
    description: z.string().trim().max(10_000).optional(),
    status: IssueStatusSchema.optional(),
    priority: IssuePrioritySchema.optional(),
    labels: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
    assigneeId: z.string().min(1).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "Provide at least one field to update",
  })

export const CreateCommentBody = z.object({
  body: z.string().trim().min(1).max(4000),
})

export const ActivityQuery = z.object({
  projectId: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
})
