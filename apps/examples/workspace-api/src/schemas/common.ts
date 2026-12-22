import * as v from "valibot"

export const Id = v.pipe(v.string(), v.minLength(1))

/** Page size from a query string: coerced to an integer between 1 and 100. */
export const Limit = v.pipe(v.unknown(), v.toNumber(), v.integer(), v.minValue(1), v.maxValue(100))

export const ProjectParams = v.object({
  projectId: v.pipe(Id, v.description("Project identifier (e.g. prj_0003)")),
})

export const IssueParams = v.object({
  projectId: v.pipe(Id, v.description("Project identifier")),
  issueId: v.pipe(Id, v.description("Issue identifier (e.g. iss_0004)")),
})

export const CursorPaginationQuery = v.object({
  cursor: v.optional(v.pipe(Id, v.description("Opaque cursor returned by the previous page"))),
  limit: v.optional(v.pipe(Limit, v.description("Maximum items per page")), 20),
})

export const ErrorEnvelopeSchema = v.object({
  error: v.object({
    status: v.number(),
    code: v.string(),
    message: v.string(),
    why: v.optional(v.string()),
    fix: v.optional(v.string()),
  }),
})
