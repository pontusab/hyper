import { Context, DateTime, Effect, Layer, PubSub, Stream } from "effect"
import { DuplicateTask, TaskNotFound, Unauthorized } from "./errors.ts"
import type { Task, TaskEvent, TaskPriority, TaskStatus } from "./schemas.ts"

// ---------------------------------------------------------------------------
// Authenticated caller (injected per-request by `requireAuth` middleware)
// ---------------------------------------------------------------------------

export interface AuthenticatedUser {
  readonly id: string
  readonly name: string
  readonly role: "member" | "admin"
}

export class CurrentUser extends Context.Service<CurrentUser, AuthenticatedUser>()(
  "example/CurrentUser",
) {}

// ---------------------------------------------------------------------------
// AuthService — Effect v4 `Context.Service` with inferred `make` + `.layer`
// ---------------------------------------------------------------------------

const DEMO_TOKENS: Record<string, AuthenticatedUser> = {
  "demo-member": { id: "u_ada", name: "Ada Lovelace", role: "member" },
  "demo-admin": { id: "u_grace", name: "Grace Hopper", role: "admin" },
}

export class AuthService extends Context.Service<AuthService>()("example/AuthService", {
  make: Effect.succeed({
    verify: Effect.fn("AuthService.verify")(function* (header: string | null) {
      if (!header?.startsWith("Bearer ")) {
        return yield* new Unauthorized({ reason: "missing_bearer_header" })
      }
      const token = header.slice("Bearer ".length).trim()
      const user = DEMO_TOKENS[token]
      if (!user) {
        return yield* new Unauthorized({ reason: "unknown_token" })
      }
      return user
    }),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make)
}

// ---------------------------------------------------------------------------
// IdGenerator — swappable in tests for deterministic IDs
// ---------------------------------------------------------------------------

export class IdGenerator extends Context.Service<IdGenerator>()("example/IdGenerator", {
  make: Effect.succeed({
    nextId: () => Effect.sync(() => `tsk_${Bun.randomUUIDv7().slice(0, 8)}`),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make)
}

// ---------------------------------------------------------------------------
// TaskRepo — scoped Layer with Effect `DateTime` + `PubSub` live event stream
// ---------------------------------------------------------------------------

export interface TaskFilter {
  readonly status?: TaskStatus | undefined
  readonly priority?: TaskPriority | undefined
}

export interface CreateTaskInput {
  readonly title: string
  readonly priority?: TaskPriority | undefined
  readonly ownerId: string
}

export interface UpdateTaskInput {
  readonly title?: string | undefined
  readonly priority?: TaskPriority | undefined
  readonly status?: TaskStatus | undefined
}

const DEFAULT_SEED: readonly Task[] = [
  {
    id: "tsk_seed1",
    title: "Adopt @hyper/effect",
    priority: "high",
    status: "open",
    ownerId: "u_ada",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
]

export class TaskRepo extends Context.Service<TaskRepo>()("example/TaskRepo", {
  make: (seed: readonly Task[] = DEFAULT_SEED) =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const store = new Map<string, Task>(seed.map((t) => [t.id, t]))

      // Scoped PubSub — automatically shut down when `app.close()` / `serverLayer` stops
      const pubsub = yield* Effect.acquireRelease(PubSub.unbounded<TaskEvent>(), (ps) =>
        PubSub.shutdown(ps),
      )

      const list = (filter?: TaskFilter) =>
        Effect.sync(() =>
          [...store.values()].filter((t) => {
            if (filter?.status !== undefined && t.status !== filter.status) return false
            if (filter?.priority !== undefined && t.priority !== filter.priority) return false
            return true
          }),
        )

      const findById = Effect.fn("TaskRepo.findById")(function* (id: string) {
        const task = store.get(id)
        if (!task) return yield* new TaskNotFound({ id })
        return task
      })

      const create = Effect.fn("TaskRepo.create")(function* (input: CreateTaskInput) {
        for (const existing of store.values()) {
          if (existing.title.toLowerCase() === input.title.toLowerCase()) {
            return yield* new DuplicateTask({ title: input.title })
          }
        }
        const [id, now] = yield* Effect.all([ids.nextId(), DateTime.now])
        const task: Task = {
          id,
          title: input.title,
          priority: input.priority ?? "medium",
          status: "open",
          ownerId: input.ownerId,
          createdAt: DateTime.formatIso(now),
        }
        store.set(task.id, task)
        yield* PubSub.publish(pubsub, { type: "task.created", task })
        return task
      })

      const update = Effect.fn("TaskRepo.update")(function* (id: string, patch: UpdateTaskInput) {
        const current = store.get(id)
        if (!current) return yield* new TaskNotFound({ id })
        const next: Task = {
          ...current,
          ...(patch.title !== undefined && { title: patch.title }),
          ...(patch.priority !== undefined && { priority: patch.priority }),
          ...(patch.status !== undefined && { status: patch.status }),
        }
        store.set(id, next)
        yield* PubSub.publish(pubsub, { type: "task.updated", task: next })
        return next
      })

      const remove = Effect.fn("TaskRepo.remove")(function* (id: string) {
        if (!store.delete(id)) return yield* new TaskNotFound({ id })
        yield* PubSub.publish(pubsub, { type: "task.deleted", id })
        return { deleted: id }
      })

      const stats = () =>
        Effect.sync(() => {
          let open = 0
          let done = 0
          for (const t of store.values()) {
            if (t.status === "done") done++
            else open++
          }
          return { total: store.size, open, done }
        })

      return {
        list,
        findById,
        create,
        update,
        remove,
        stats,
        events: Stream.fromPubSub(pubsub),
      }
    }),
}) {
  static readonly layer = Layer.effect(this, this.make())
  static readonly test = (seed: readonly Task[] = []) => Layer.effect(this, this.make(seed))
}

/** Root production Layer composing all services. */
export const AppLive = Layer.mergeAll(
  AuthService.layer,
  IdGenerator.layer,
  TaskRepo.layer.pipe(Layer.provide(IdGenerator.layer)),
)
