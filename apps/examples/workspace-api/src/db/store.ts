import type {
  ActivityEvent,
  ActivityType,
  CommentRecord,
  IssuePriority,
  IssueRecord,
  IssueStatus,
  PageResult,
  ProjectRecord,
  UserRecord,
  UserRole,
} from "./schema.ts"

export interface CreateUserInput {
  readonly email: string
  readonly name: string
  readonly role?: UserRole
  readonly password: string
}

export interface CreateProjectInput {
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly ownerId: string
}

export interface UpdateProjectInput {
  readonly name?: string | undefined
  readonly description?: string | undefined
  readonly archived?: boolean | undefined
}

export interface CreateIssueInput {
  readonly projectId: string
  readonly title: string
  readonly description: string
  readonly priority: IssuePriority
  readonly labels: readonly string[]
  readonly reporterId: string
  readonly assigneeId: string | null
}

export interface UpdateIssueInput {
  readonly title?: string | undefined
  readonly description?: string | undefined
  readonly status?: IssueStatus | undefined
  readonly priority?: IssuePriority | undefined
  readonly labels?: readonly string[] | undefined
  readonly assigneeId?: string | null | undefined
}

export interface IssueListFilter {
  readonly status?: IssueStatus | undefined
  readonly priority?: IssuePriority | undefined
  readonly assigneeId?: string | undefined
  readonly label?: string | undefined
  readonly search?: string | undefined
  readonly cursor?: string | undefined
  readonly limit: number
}

type ActivityListener = (event: ActivityEvent) => void

/**
 * In-memory workspace repository with cursor pagination, activity pub/sub,
 * and `Symbol.asyncDispose` so Hyper cleanly tears it down on shutdown.
 *
 * Swap this implementation for `Bun.sql` / Drizzle / SQLite without changing
 * a single route handler.
 */
export class WorkspaceStore implements AsyncDisposable {
  readonly #users = new Map<string, UserRecord>()
  readonly #usersByEmail = new Map<string, string>()
  readonly #projects = new Map<string, ProjectRecord>()
  readonly #projectsBySlug = new Map<string, string>()
  readonly #issues = new Map<string, IssueRecord>()
  readonly #comments = new Map<string, CommentRecord[]>()
  readonly #activity: ActivityEvent[] = []
  readonly #listeners = new Set<ActivityListener>()
  readonly #issueSeqByProject = new Map<string, number>()

  #idCounter = 0
  #closed = false

  private constructor() {}

  static createSeeded(): WorkspaceStore {
    const store = new WorkspaceStore()
    const seedPasswordHash = Bun.password.hashSync("password123!", {
      algorithm: "argon2id",
      memoryCost: 4096,
      timeCost: 2,
    })

    const admin = store.#insertSeedUser({
      email: "ada@acme.dev",
      name: "Ada Lovelace",
      role: "admin",
      passwordHash: seedPasswordHash,
    })
    const member = store.#insertSeedUser({
      email: "grace@acme.dev",
      name: "Grace Hopper",
      role: "member",
      passwordHash: seedPasswordHash,
    })

    const core = store.createProject({
      slug: "core-api",
      name: "Core API",
      description: "Primary Bun + Hyper backend platform.",
      ownerId: admin.id,
    })
    store.addProjectMember(core.id, member.id, admin.id)

    store.createIssue({
      projectId: core.id,
      title: "Add cursor pagination to issue search",
      description: "Replace offset pagination with stable ID cursors.",
      priority: "high",
      labels: ["api", "performance"],
      reporterId: admin.id,
      assigneeId: member.id,
    })
    store.createIssue({
      projectId: core.id,
      title: "Document OpenAPI 3.1 projection workflow",
      description: "Include Zod v4 schema examples in /docs.",
      priority: "medium",
      labels: ["docs"],
      reporterId: member.id,
      assigneeId: admin.id,
    })

    return store
  }

  #insertSeedUser(input: {
    readonly email: string
    readonly name: string
    readonly role: UserRole
    readonly passwordHash: string
  }): UserRecord {
    const email = input.email.trim().toLowerCase()
    const user: UserRecord = {
      id: this.#nextId("usr"),
      email,
      name: input.name,
      role: input.role,
      passwordHash: input.passwordHash,
      createdAt: new Date().toISOString(),
    }
    this.#users.set(user.id, user)
    this.#usersByEmail.set(email, user.id)
    return user
  }

  #nextId(prefix: string): string {
    this.#idCounter += 1
    return `${prefix}_${String(this.#idCounter).padStart(4, "0")}`
  }

  #recordActivity(
    type: ActivityType,
    actorId: string,
    projectId: string,
    resourceId: string,
    summary: string,
  ): ActivityEvent {
    const event: ActivityEvent = {
      id: this.#nextId("evt"),
      type,
      actorId,
      projectId,
      resourceId,
      summary,
      timestamp: new Date().toISOString(),
    }
    this.#activity.push(event)
    if (this.#activity.length > 500) this.#activity.shift()
    for (const listener of this.#listeners) listener(event)
    return event
  }

  ping(): { readonly ok: boolean; readonly details: Record<string, number> } {
    return {
      ok: !this.#closed,
      details: {
        users: this.#users.size,
        projects: this.#projects.size,
        issues: this.#issues.size,
      },
    }
  }

  // -----------------------------------------------------------------
  // Users
  // -----------------------------------------------------------------

  async createUser(input: CreateUserInput): Promise<UserRecord> {
    const normalizedEmail = input.email.trim().toLowerCase()
    const passwordHash = await Bun.password.hash(input.password, {
      algorithm: "argon2id",
      memoryCost: 4096,
      timeCost: 2,
    })
    const user: UserRecord = {
      id: this.#nextId("usr"),
      email: normalizedEmail,
      name: input.name.trim(),
      role: input.role ?? "member",
      passwordHash,
      createdAt: new Date().toISOString(),
    }
    this.#users.set(user.id, user)
    this.#usersByEmail.set(normalizedEmail, user.id)
    return user
  }

  findUserById(id: string): UserRecord | undefined {
    return this.#users.get(id)
  }

  findUserByEmail(email: string): UserRecord | undefined {
    const id = this.#usersByEmail.get(email.trim().toLowerCase())
    return id ? this.#users.get(id) : undefined
  }

  async verifyUserPassword(user: UserRecord, password: string): Promise<boolean> {
    return Bun.password.verify(password, user.passwordHash)
  }

  // -----------------------------------------------------------------
  // Projects
  // -----------------------------------------------------------------

  listProjectsForUser(
    userId: string,
    role: UserRole,
    includeArchived = false,
  ): readonly ProjectRecord[] {
    const result: ProjectRecord[] = []
    for (const project of this.#projects.values()) {
      if (!includeArchived && project.archived) continue
      if (role === "admin" || project.memberIds.includes(userId)) {
        result.push(project)
      }
    }
    return result
  }

  findProjectById(id: string): ProjectRecord | undefined {
    return this.#projects.get(id)
  }

  findProjectBySlug(slug: string): ProjectRecord | undefined {
    const id = this.#projectsBySlug.get(slug.toLowerCase())
    return id ? this.#projects.get(id) : undefined
  }

  createProject(input: CreateProjectInput): ProjectRecord {
    const now = new Date().toISOString()
    const slug = input.slug.toLowerCase()
    const project: ProjectRecord = {
      id: this.#nextId("prj"),
      slug,
      name: input.name.trim(),
      description: input.description.trim(),
      ownerId: input.ownerId,
      memberIds: [input.ownerId],
      archived: false,
      createdAt: now,
      updatedAt: now,
    }
    this.#projects.set(project.id, project)
    this.#projectsBySlug.set(slug, project.id)
    this.#recordActivity(
      "project.created",
      input.ownerId,
      project.id,
      project.id,
      `Created project ${project.name}`,
    )
    return project
  }

  updateProject(id: string, patch: UpdateProjectInput, actorId: string): ProjectRecord | undefined {
    const current = this.#projects.get(id)
    if (!current) return undefined
    const updated: ProjectRecord = {
      ...current,
      ...(patch.name !== undefined && { name: patch.name.trim() }),
      ...(patch.description !== undefined && { description: patch.description.trim() }),
      ...(patch.archived !== undefined && { archived: patch.archived }),
      updatedAt: new Date().toISOString(),
    }
    this.#projects.set(id, updated)
    this.#recordActivity(
      patch.archived ? "project.archived" : "project.updated",
      actorId,
      id,
      id,
      patch.archived ? `Archived project ${updated.name}` : `Updated project ${updated.name}`,
    )
    return updated
  }

  addProjectMember(
    projectId: string,
    memberId: string,
    actorId: string,
  ): ProjectRecord | undefined {
    const current = this.#projects.get(projectId)
    if (!current) return undefined
    if (current.memberIds.includes(memberId)) return current
    const updated: ProjectRecord = {
      ...current,
      memberIds: [...current.memberIds, memberId],
      updatedAt: new Date().toISOString(),
    }
    this.#projects.set(projectId, updated)
    this.#recordActivity(
      "project.member_added",
      actorId,
      projectId,
      memberId,
      `Added member ${memberId} to ${updated.name}`,
    )
    return updated
  }

  projectStats(projectId: string): {
    readonly total: number
    readonly byStatus: Record<IssueStatus, number>
    readonly byPriority: Record<IssuePriority, number>
  } {
    const byStatus: Record<IssueStatus, number> = {
      open: 0,
      in_progress: 0,
      done: 0,
      canceled: 0,
    }
    const byPriority: Record<IssuePriority, number> = {
      low: 0,
      medium: 0,
      high: 0,
      urgent: 0,
    }
    let total = 0
    for (const issue of this.#issues.values()) {
      if (issue.projectId !== projectId) continue
      total += 1
      byStatus[issue.status] += 1
      byPriority[issue.priority] += 1
    }
    return { total, byStatus, byPriority }
  }

  // -----------------------------------------------------------------
  // Issues & Comments
  // -----------------------------------------------------------------

  listIssues(projectId: string, filter: IssueListFilter): PageResult<IssueRecord> {
    const q = filter.search?.trim().toLowerCase()
    const matched: IssueRecord[] = []
    for (const issue of this.#issues.values()) {
      if (issue.projectId !== projectId) continue
      if (filter.status && issue.status !== filter.status) continue
      if (filter.priority && issue.priority !== filter.priority) continue
      if (filter.assigneeId && issue.assigneeId !== filter.assigneeId) continue
      if (filter.label && !issue.labels.includes(filter.label)) continue
      if (
        q &&
        !issue.title.toLowerCase().includes(q) &&
        !issue.description.toLowerCase().includes(q)
      ) {
        continue
      }
      matched.push(issue)
    }

    const total = matched.length
    let startIdx = 0
    if (filter.cursor) {
      const idx = matched.findIndex((item) => item.id === filter.cursor)
      startIdx = idx === -1 ? matched.length : idx + 1
    }

    const slice = matched.slice(startIdx, startIdx + filter.limit)
    const hasMore = startIdx + filter.limit < matched.length
    const nextCursor = hasMore && slice.length > 0 ? (slice[slice.length - 1]?.id ?? null) : null

    return { items: slice, nextCursor, total }
  }

  findIssue(projectId: string, issueId: string): IssueRecord | undefined {
    const issue = this.#issues.get(issueId)
    if (!issue || issue.projectId !== projectId) return undefined
    return issue
  }

  createIssue(input: CreateIssueInput): IssueRecord {
    const now = new Date().toISOString()
    const nextNumber = (this.#issueSeqByProject.get(input.projectId) ?? 0) + 1
    this.#issueSeqByProject.set(input.projectId, nextNumber)

    const issue: IssueRecord = {
      id: this.#nextId("iss"),
      number: nextNumber,
      projectId: input.projectId,
      title: input.title.trim(),
      description: input.description.trim(),
      status: "open",
      priority: input.priority,
      labels: [...new Set(input.labels.map((l) => l.trim().toLowerCase()).filter(Boolean))],
      reporterId: input.reporterId,
      assigneeId: input.assigneeId,
      createdAt: now,
      updatedAt: now,
    }
    this.#issues.set(issue.id, issue)
    this.#recordActivity(
      "issue.created",
      input.reporterId,
      input.projectId,
      issue.id,
      `Opened #${issue.number}: ${issue.title}`,
    )
    return issue
  }

  updateIssue(
    projectId: string,
    issueId: string,
    patch: UpdateIssueInput,
    actorId: string,
  ): IssueRecord | undefined {
    const current = this.findIssue(projectId, issueId)
    if (!current) return undefined
    const updated: IssueRecord = {
      ...current,
      ...(patch.title !== undefined && { title: patch.title.trim() }),
      ...(patch.description !== undefined && { description: patch.description.trim() }),
      ...(patch.status !== undefined && { status: patch.status }),
      ...(patch.priority !== undefined && { priority: patch.priority }),
      ...(patch.labels !== undefined && {
        labels: [...new Set(patch.labels.map((l) => l.trim().toLowerCase()).filter(Boolean))],
      }),
      ...(patch.assigneeId !== undefined && { assigneeId: patch.assigneeId }),
      updatedAt: new Date().toISOString(),
    }
    this.#issues.set(issueId, updated)
    this.#recordActivity(
      "issue.updated",
      actorId,
      projectId,
      issueId,
      `Updated #${updated.number} (${updated.status})`,
    )
    return updated
  }

  deleteIssue(projectId: string, issueId: string, actorId: string): IssueRecord | undefined {
    const current = this.findIssue(projectId, issueId)
    if (!current) return undefined
    this.#issues.delete(issueId)
    this.#comments.delete(issueId)
    this.#recordActivity(
      "issue.deleted",
      actorId,
      projectId,
      issueId,
      `Deleted #${current.number}: ${current.title}`,
    )
    return current
  }

  listComments(issueId: string): readonly CommentRecord[] {
    return this.#comments.get(issueId) ?? []
  }

  addComment(projectId: string, issueId: string, authorId: string, body: string): CommentRecord {
    const comment: CommentRecord = {
      id: this.#nextId("cmt"),
      issueId,
      projectId,
      authorId,
      body: body.trim(),
      createdAt: new Date().toISOString(),
    }
    const list = this.#comments.get(issueId) ?? []
    list.push(comment)
    this.#comments.set(issueId, list)
    this.#recordActivity(
      "comment.created",
      authorId,
      projectId,
      comment.id,
      `Commented on issue ${issueId}`,
    )
    return comment
  }

  // -----------------------------------------------------------------
  // Activity feed & SSE subscriptions
  // -----------------------------------------------------------------

  recentActivity(limit: number, projectId?: string): readonly ActivityEvent[] {
    const filtered = projectId
      ? this.#activity.filter((e) => e.projectId === projectId)
      : this.#activity
    return filtered.slice(-limit).reverse()
  }

  subscribeActivity(listener: ActivityListener): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.#closed = true
    this.#listeners.clear()
  }
}
