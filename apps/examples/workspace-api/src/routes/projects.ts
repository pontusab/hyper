import { Hyper, type Middleware, created, ok } from "@hyper/core"
import "../context.ts"
import {
  projectAccessDeniedError,
  projectNotFoundError,
  projectSlugConflictError,
  userNotFoundError,
} from "../errors.ts"
import { assertProjectMember, getAuthUser, requireRole } from "../middleware/auth.ts"
import { ErrorEnvelopeSchema, ProjectParams } from "../schemas/common.ts"
import {
  AddMemberBody,
  CreateProjectBody,
  ListProjectsQuery,
  UpdateProjectBody,
} from "../schemas/projects.ts"

/**
 * `/api/v1/projects` routes — project CRUD, stats, and member management.
 *
 * Mounted beneath the authenticated `/api/v1` sub-app in `src/app.ts`.
 */
export function createProjectRoutes(mutationIdempotency: Middleware) {
  return new Hyper()
    .get(
      "/",
      {
        query: ListProjectsQuery,
        meta: {
          name: "projects.list",
          summary: "List projects accessible to the authenticated user",
          tags: ["Projects"],
        },
      },
      ({ query, ctx }) => {
        const user = getAuthUser(ctx)
        const items =
          ctx.timing?.measure(
            "store.projects",
            () => ctx.store.listProjectsForUser(user.id, user.role, query.includeArchived),
            "List projects",
          ) ?? ctx.store.listProjectsForUser(user.id, user.role, query.includeArchived)
        return ok({ items, total: items.length })
      },
    )
    .post(
      "/",
      {
        body: CreateProjectBody,
        use: [mutationIdempotency],
        throws: { 409: ErrorEnvelopeSchema },
        meta: {
          name: "projects.create",
          summary: "Create a new workspace project (supports Idempotency-Key)",
          tags: ["Projects"],
        },
      },
      ({ body, ctx }) => {
        const user = getAuthUser(ctx)
        if (ctx.store.findProjectBySlug(body.slug)) {
          throw projectSlugConflictError(body.slug)
        }
        const project = ctx.store.createProject({
          slug: body.slug,
          name: body.name,
          description: body.description,
          ownerId: user.id,
        })
        return created(project)
      },
    )
    .get(
      "/:projectId",
      {
        params: ProjectParams,
        throws: { 403: ErrorEnvelopeSchema, 404: ErrorEnvelopeSchema },
        meta: {
          name: "projects.get",
          summary: "Get a project and its issue breakdown stats",
          tags: ["Projects"],
        },
      },
      ({ params, ctx }) => {
        const project = assertProjectMember(ctx, params.projectId)
        const stats = ctx.store.projectStats(project.id)
        return ok({ project, stats })
      },
    )
    .patch(
      "/:projectId",
      {
        params: ProjectParams,
        body: UpdateProjectBody,
        throws: { 403: ErrorEnvelopeSchema, 404: ErrorEnvelopeSchema },
        meta: {
          name: "projects.update",
          summary: "Update or archive a project (owner or admin)",
          tags: ["Projects"],
        },
      },
      ({ params, body, ctx }) => {
        const user = getAuthUser(ctx)
        const existing = assertProjectMember(ctx, params.projectId)
        if (existing.ownerId !== user.id && user.role !== "admin") {
          throw projectAccessDeniedError(params.projectId)
        }
        const updated = ctx.store.updateProject(existing.id, body, user.id)
        if (!updated) throw projectNotFoundError(params.projectId)
        return ok(updated)
      },
    )
    .post(
      "/:projectId/members",
      {
        params: ProjectParams,
        body: AddMemberBody,
        use: [requireRole("admin")],
        throws: { 403: ErrorEnvelopeSchema, 404: ErrorEnvelopeSchema },
        meta: {
          name: "projects.addMember",
          summary: "Add a user to a project (admin only)",
          tags: ["Projects"],
        },
      },
      ({ params, body, ctx }) => {
        const actor = getAuthUser(ctx)
        const project = ctx.store.findProjectById(params.projectId)
        if (!project) throw projectNotFoundError(params.projectId)
        if (!ctx.store.findUserById(body.userId)) throw userNotFoundError(body.userId)
        const updated = ctx.store.addProjectMember(project.id, body.userId, actor.id)
        if (!updated) throw projectNotFoundError(params.projectId)
        return ok(updated)
      },
    )
}
