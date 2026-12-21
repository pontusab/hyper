import type { AppConfigValues } from "./config.ts"
import type { PublicUser } from "./db/schema.ts"
import type { WorkspaceStore } from "./db/store.ts"

/**
 * Shared module augmentation for Hyper's `AppContext`.
 *
 * Importing this file (or referencing it via `src/app.ts`) makes `ctx.store`,
 * `ctx.config`, `ctx.requestId`, and `ctx.currentUser` strongly typed across
 * every modular route file and middleware.
 */
declare module "@hyper/core" {
  interface AppContext {
    readonly store: WorkspaceStore
    readonly config: AppConfigValues
    readonly requestId: string
    readonly currentUser?: PublicUser
  }
}

export type { AppConfigValues, PublicUser, WorkspaceStore }
