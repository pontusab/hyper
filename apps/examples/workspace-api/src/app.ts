import { Hyper, STRICT_SECURITY, ok } from "@hyper/core"
import { cors } from "@hyper/cors"
import { health } from "@hyper/health"
import { idempotency } from "@hyper/idempotency"
import { type LogDrain, log, memoryDrain, stdoutDrain } from "@hyper/log"
import { openapiHandlers } from "@hyper/openapi"
import { valibotConverter } from "@hyper/openapi-valibot"
import { authRateLimit } from "@hyper/rate-limit"
import { timingPlugin } from "@hyper/timing"
import { type AppConfigValues, loadConfig } from "./config.ts"
import "./context.ts"
import { WorkspaceStore } from "./db/store.ts"
import { createRequireAuth } from "./middleware/auth.ts"
import { requestIdPlugin } from "./middleware/request-id.ts"
import { createActivityRoutes } from "./routes/activity.ts"
import { createAuthRoutes } from "./routes/auth.ts"
import { createIssueRoutes } from "./routes/issues.ts"
import { createProjectRoutes } from "./routes/projects.ts"

export interface CreateWorkspaceAppOptions {
  readonly config?: Partial<AppConfigValues>
  readonly store?: WorkspaceStore
  readonly logDrain?: LogDrain
}

/**
 * Factory for building an isolated Workspace API instance.
 *
 * Production calls `createWorkspaceApp()` once at module scope; tests call it
 * per suite with a fresh store and `memoryDrain()` for zero shared state.
 */
export function createWorkspaceApp(options: CreateWorkspaceAppOptions = {}) {
  const config = loadConfig(process.env, options.config)
  const store = options.store ?? WorkspaceStore.createSeeded()
  const drain = options.logDrain ?? (config.nodeEnv === "test" ? memoryDrain() : stdoutDrain())

  const requireAuth = createRequireAuth(config)
  const mutationIdempotency = idempotency({ ttlMs: 1000 * 60 * 60 })

  const app = new Hyper({
    name: "workspace-api",
    port: config.port,
    security: STRICT_SECURITY,
  })
    // Core observability, resilience, and transport plugins
    .use(
      health({
        checks: {
          store: () => store.ping(),
        },
      }),
    )
    .use(
      cors({
        origin: config.corsOrigins,
        credentials: true,
        exposeHeaders: ["x-request-id", "server-timing", "idempotent-replayed"],
      }),
    )
    .use(timingPlugin({ crossOrigin: true }))
    .use(log({ service: "workspace-api", drains: [drain] }))
    .use(authRateLimit({ limit: config.authRateLimit, window: "1m" }))
    .use(requestIdPlugin())
    // Singleton services (auto-disposed via Symbol.asyncDispose on shutdown)
    .decorate(() => ({ store, config }))
    // Per-request derived context
    .derive(({ req }) => ({
      requestId: req.headers.get("x-request-id") ?? crypto.randomUUID(),
    }))
    // Zero-overhead static root banner
    .get("/", () =>
      ok({
        name: "Hyper Workspace API",
        version: "1.0.0",
        docs: "/docs",
        openapi: "/openapi.json",
        health: "/healthz",
      }),
    )
    // Public + auth routes
    .use("/api/v1/auth", createAuthRoutes(requireAuth))
    // Authenticated API v1 sub-app — `requireAuth` wraps every mounted route outermost
    .use(
      "/api/v1",
      new Hyper()
        .use(requireAuth)
        .use("/projects", createProjectRoutes(mutationIdempotency))
        .use("/projects/:projectId/issues", createIssueRoutes(mutationIdempotency))
        .use("/activity", createActivityRoutes()),
    )

  // Project OpenAPI 3.1 spec + interactive Swagger UI from Valibot route schemas
  const docs = openapiHandlers(app.build(), {
    title: "Hyper Workspace API",
    version: "1.0.0",
    description:
      "Multi-file Hyper API example with JWT auth, RBAC, Valibot validation, idempotency, health probes, and SSE.",
    converters: [valibotConverter],
  })

  app.get("/openapi.json", ({ req }) => docs.spec(req)).get("/docs", ({ req }) => docs.docs(req))

  return app
}

export const api = createWorkspaceApp()

// Bun natively auto-serves the default export (`bun --hot src/app.ts`)
export default api
