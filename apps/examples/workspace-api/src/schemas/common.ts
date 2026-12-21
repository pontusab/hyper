import { z } from "zod"

export const ProjectParams = z.object({
  projectId: z.string().min(1).describe("Project identifier (e.g. prj_0003)"),
})

export const IssueParams = z.object({
  projectId: z.string().min(1).describe("Project identifier"),
  issueId: z.string().min(1).describe("Issue identifier (e.g. iss_0004)"),
})

export const CursorPaginationQuery = z.object({
  cursor: z.string().min(1).optional().describe("Opaque cursor returned by the previous page"),
  limit: z.coerce.number().int().min(1).max(100).default(20).describe("Maximum items per page"),
})

export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    status: z.number(),
    code: z.string(),
    message: z.string(),
    why: z.string().optional(),
    fix: z.string().optional(),
  }),
})
