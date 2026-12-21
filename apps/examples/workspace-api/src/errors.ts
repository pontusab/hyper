import { createError } from "@hyper/core"

export function emailInUseError(email: string) {
  return createError({
    status: 409,
    code: "email_already_registered",
    message: `An account with email '${email}' already exists.`,
    why: "User email addresses must be unique across the workspace.",
    fix: "Sign in via POST /api/v1/auth/login or register with a different email address.",
  })
}

export function invalidCredentialsError() {
  return createError({
    status: 401,
    code: "invalid_credentials",
    message: "Invalid email or password.",
    why: "No account matched the supplied credentials.",
    fix: "Check the email and password and retry POST /api/v1/auth/login.",
  })
}

export function projectNotFoundError(projectId: string) {
  return createError({
    status: 404,
    code: "project_not_found",
    message: `Project '${projectId}' was not found.`,
    why: "No active project matches the supplied identifier.",
    fix: "List accessible projects via GET /api/v1/projects to obtain a valid projectId.",
  })
}

export function projectSlugConflictError(slug: string) {
  return createError({
    status: 409,
    code: "project_slug_taken",
    message: `Project slug '${slug}' is already in use.`,
    why: "Project slugs must be unique within the workspace.",
    fix: "Choose a distinct lowercase slug and retry.",
  })
}

export function projectAccessDeniedError(projectId: string) {
  return createError({
    status: 403,
    code: "project_access_denied",
    message: `You do not have access to project '${projectId}'.`,
    why: "Only project members or workspace admins can access this resource.",
    fix: "Ask a project owner or workspace admin to add you via POST /api/v1/projects/:projectId/members.",
  })
}

export function issueNotFoundError(issueId: string, projectId: string) {
  return createError({
    status: 404,
    code: "issue_not_found",
    message: `Issue '${issueId}' was not found in project '${projectId}'.`,
    why: "No issue with this id exists in the specified project.",
    fix: `List issues via GET /api/v1/projects/${projectId}/issues to find a valid issueId.`,
  })
}

export function userNotFoundError(userId: string) {
  return createError({
    status: 404,
    code: "user_not_found",
    message: `User '${userId}' was not found.`,
    why: "No registered user matches the supplied identifier.",
    fix: "Verify the user id before assigning issues or adding project members.",
  })
}

export function forbiddenRoleError(requiredRole: string, actualRole: string) {
  return createError({
    status: 403,
    code: "insufficient_role",
    message: `This action requires the '${requiredRole}' role.`,
    why: `Authenticated user has role '${actualRole}'.`,
    fix: "Authenticate as an administrator or request elevated permissions.",
  })
}
