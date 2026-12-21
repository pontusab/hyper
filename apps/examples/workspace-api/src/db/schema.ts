export type UserRole = "admin" | "member"

export interface UserRecord {
  readonly id: string
  readonly email: string
  readonly name: string
  readonly role: UserRole
  readonly passwordHash: string
  readonly createdAt: string
}

/** Public user projection — never leaks `passwordHash`. */
export interface PublicUser {
  readonly id: string
  readonly email: string
  readonly name: string
  readonly role: UserRole
  readonly createdAt: string
}

export interface ProjectRecord {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly ownerId: string
  readonly memberIds: readonly string[]
  readonly archived: boolean
  readonly createdAt: string
  readonly updatedAt: string
}

export type IssueStatus = "open" | "in_progress" | "done" | "canceled"
export type IssuePriority = "low" | "medium" | "high" | "urgent"

export interface IssueRecord {
  readonly id: string
  readonly number: number
  readonly projectId: string
  readonly title: string
  readonly description: string
  readonly status: IssueStatus
  readonly priority: IssuePriority
  readonly labels: readonly string[]
  readonly reporterId: string
  readonly assigneeId: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface CommentRecord {
  readonly id: string
  readonly issueId: string
  readonly projectId: string
  readonly authorId: string
  readonly body: string
  readonly createdAt: string
}

export type ActivityType =
  | "project.created"
  | "project.updated"
  | "project.archived"
  | "project.member_added"
  | "issue.created"
  | "issue.updated"
  | "issue.deleted"
  | "comment.created"

export interface ActivityEvent {
  readonly id: string
  readonly type: ActivityType
  readonly actorId: string
  readonly projectId: string
  readonly resourceId: string
  readonly summary: string
  readonly timestamp: string
}

export interface PageResult<T> {
  readonly items: readonly T[]
  readonly nextCursor: string | null
  readonly total: number
}

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    createdAt: user.createdAt,
  }
}
