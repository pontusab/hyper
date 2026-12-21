import { Hyper, type Middleware, created, noContent, ok } from "@hyper/core"
import "../context.ts"
import { issueNotFoundError, userNotFoundError } from "../errors.ts"
import { assertProjectMember, getAuthUser, requireRole } from "../middleware/auth.ts"
import { ErrorEnvelopeSchema, IssueParams, ProjectParams } from "../schemas/common.ts"
import {
  CreateCommentBody,
  CreateIssueBody,
  ListIssuesQuery,
  UpdateIssueBody,
} from "../schemas/issues.ts"

/**
 * `/api/v1/projects/:projectId/issues` routes — issue CRUD, cursor pagination,
 * multi-field filtering, and threaded comments.
 *
 * Mounted beneath the authenticated `/api/v1` sub-app in `src/app.ts`.
 */
export function createIssueRoutes(mutationIdempotency: Middleware) {
  return new Hyper()
    .get(
      "/",
      {
        params: ProjectParams,
        query: ListIssuesQuery,
        throws: { 403: ErrorEnvelopeSchema, 404: ErrorEnvelopeSchema },
        meta: {
          name: "issues.list",
          summary: "List project issues with filters and cursor pagination",
          tags: ["Issues"],
        },
      },
      ({ params, query, ctx }) => {
        assertProjectMember(ctx, params.projectId)
        const page =
          ctx.timing?.measure(
            "store.issues",
            () => ctx.store.listIssues(params.projectId, query),
            "Filter & paginate issues",
          ) ?? ctx.store.listIssues(params.projectId, query)
        return ok(page)
      },
    )
    .post(
      "/",
      {
        params: ProjectParams,
        body: CreateIssueBody,
        use: [mutationIdempotency],
        throws: { 403: ErrorEnvelopeSchema, 404: ErrorEnvelopeSchema },
        meta: {
          name: "issues.create",
          summary: "Create an issue inside a project (supports Idempotency-Key)",
          tags: ["Issues"],
        },
      },
      ({ params, body, ctx }) => {
        const user = getAuthUser(ctx)
        assertProjectMember(ctx, params.projectId)
        if (body.assigneeId !== null && !ctx.store.findUserById(body.assigneeId)) {
          throw userNotFoundError(body.assigneeId)
        }
        const issue = ctx.store.createIssue({
          projectId: params.projectId,
          title: body.title,
          description: body.description,
          priority: body.priority,
          labels: body.labels,
          reporterId: user.id,
          assigneeId: body.assigneeId,
        })
        return created(issue)
      },
    )
    .get(
      "/:issueId",
      {
        params: IssueParams,
        throws: { 403: ErrorEnvelopeSchema, 404: ErrorEnvelopeSchema },
        meta: {
          name: "issues.get",
          summary: "Get an issue and its comments",
          tags: ["Issues"],
        },
      },
      ({ params, ctx }) => {
        assertProjectMember(ctx, params.projectId)
        const issue = ctx.store.findIssue(params.projectId, params.issueId)
        if (!issue) throw issueNotFoundError(params.issueId, params.projectId)
        const comments = ctx.store.listComments(issue.id)
        return ok({ issue, comments })
      },
    )
    .patch(
      "/:issueId",
      {
        params: IssueParams,
        body: UpdateIssueBody,
        throws: { 403: ErrorEnvelopeSchema, 404: ErrorEnvelopeSchema },
        meta: {
          name: "issues.update",
          summary: "Update issue status, priority, labels, or assignee",
          tags: ["Issues"],
        },
      },
      ({ params, body, ctx }) => {
        const user = getAuthUser(ctx)
        assertProjectMember(ctx, params.projectId)
        if (
          body.assigneeId !== undefined &&
          body.assigneeId !== null &&
          !ctx.store.findUserById(body.assigneeId)
        ) {
          throw userNotFoundError(body.assigneeId)
        }
        const updated = ctx.store.updateIssue(params.projectId, params.issueId, body, user.id)
        if (!updated) throw issueNotFoundError(params.issueId, params.projectId)
        return ok(updated)
      },
    )
    .delete(
      "/:issueId",
      {
        params: IssueParams,
        use: [requireRole("admin")],
        throws: { 403: ErrorEnvelopeSchema, 404: ErrorEnvelopeSchema },
        meta: {
          name: "issues.delete",
          summary: "Delete an issue (admin only)",
          tags: ["Issues"],
        },
      },
      ({ params, ctx }) => {
        const user = getAuthUser(ctx)
        assertProjectMember(ctx, params.projectId)
        const removed = ctx.store.deleteIssue(params.projectId, params.issueId, user.id)
        if (!removed) throw issueNotFoundError(params.issueId, params.projectId)
        return noContent()
      },
    )
    .post(
      "/:issueId/comments",
      {
        params: IssueParams,
        body: CreateCommentBody,
        throws: { 403: ErrorEnvelopeSchema, 404: ErrorEnvelopeSchema },
        meta: {
          name: "issues.addComment",
          summary: "Post a comment on an issue",
          tags: ["Issues"],
        },
      },
      ({ params, body, ctx }) => {
        const user = getAuthUser(ctx)
        assertProjectMember(ctx, params.projectId)
        const issue = ctx.store.findIssue(params.projectId, params.issueId)
        if (!issue) throw issueNotFoundError(params.issueId, params.projectId)
        const comment = ctx.store.addComment(params.projectId, issue.id, user.id, body.body)
        return created(comment)
      },
    )
}
