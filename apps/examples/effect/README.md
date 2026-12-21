# example-effect

A complete, production-style Task API showcasing **`@hyper/effect`** + **Effect v4** end to end:

- **Services & Scoped Layers** (`src/services.ts`) — Effect v4 `Context.Service` with inferred `make` + `.layer` (`AuthService`, deterministic `IdGenerator`, and scoped `TaskRepo` backed by Effect `DateTime.now` + a `PubSub` live event bus that shuts down cleanly on `app.close()` / server exit).
- **Typed Domain & HTTP Errors** (`src/errors.ts`) — `Schema.TaggedError` (`TaskNotFound`, `DuplicateTask`) mapped via `.catchTags()`, plus yieldable `TaggedHttpError` (`Unauthorized`, `ForbiddenAction`) with `why` & `fix`.
- **Single-Fiber Effect Middleware** (`src/middleware.ts`) — `requireAuth` verifies bearer tokens via `AuthService` and provides `CurrentUser` into downstream route handlers with `Effect.provideService`.
- **Effect Schema Validation + OpenAPI 3.1** (`src/schemas.ts`, `src/app.ts`) — raw Effect `Schema` in `params`, `query`, and `body`, projected to `/openapi.json` and `/docs` via `effectSchemaConverter`.
- **Live SSE Streaming** (`GET /tasks/events`) — `effectSse(Stream.fromPubSub(...))` with automatic fiber interruption on client disconnect.
- **Pure Effect Server Lifecycle** (`src/server.ts`) — boots via `serverLayer(api, { port })` + `HyperServer`, or via Bun auto-serve (`bun --hot src/app.ts`).
- **Deterministic Layer Testing** (`test/effect.test.ts`) — `api.withLayer(makeTestLayer())` swaps `IdGenerator` and `TaskRepo` without mutating the production app.

## Run

```bash
bun run dev      # bun --hot src/app.ts (Bun auto-serve)
bun run start    # bun src/server.ts (pure Effect serverLayer)
bun test
```

## Try it

```bash
curl http://localhost:3000/health
curl http://localhost:3000/tasks
curl -X POST http://localhost:3000/tasks \
  -H "Authorization: Bearer demo-member" \
  -H "Content-Type: application/json" \
  -d '{"title":"Ship Effect","priority":"high"}'
curl -N http://localhost:3000/tasks/events
curl http://localhost:3000/openapi.json
```
