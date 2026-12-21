# @hyper/effect

Opt-in [Effect v4](https://effect.website) plugin for Hyper — native Effect handlers, `Context.Service` & `Layer` dependency injection, typed error mapping, Effect `Schema` validation & OpenAPI 3.1 projection, single-fiber Effect middleware, streaming/SSE, and abort-driven fiber interruption, with **zero overhead when unused**.

## Install

```bash
bunx hyper add effect
bun add effect
```

Wires the alias `@hyper/effect` to `src/hyper/effect/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

### Opt-in plugin on `new Hyper()`

```ts
import { Hyper, created } from "@hyper/core"
import { effectPlugin } from "@hyper/effect"
import { Context, Effect, Layer, Schema } from "effect"

class UserNotFound extends Schema.TaggedError<UserNotFound>()("UserNotFound", {
  id: Schema.String,
}) {}

class UserRepo extends Context.Service<UserRepo>()("UserRepo", {
  make: Effect.succeed({
    findById: Effect.fn("UserRepo.findById")(function* (id: string) {
      if (id !== "1") return yield* new UserNotFound({ id })
      return { id: "1", name: "Ada" }
    }),
    create: Effect.fn("UserRepo.create")(function* (name: string) {
      return { id: "2", name }
    }),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make)
}

const CreateUser = Schema.Struct({ name: Schema.NonEmptyString })

export default new Hyper()
  .use(effectPlugin({ layer: UserRepo.layer }))
  .catchTag("UserNotFound", (e: UserNotFound) => ({
    status: 404,
    code: "user_not_found",
    message: `User ${e.id} was not found.`,
  }))
  .get("/users/:id", ({ params }) => UserRepo.use((repo) => repo.findById(params.id)))
  .post("/users", { body: CreateUser }, ({ body }) =>
    Effect.gen(function* () {
      const repo = yield* UserRepo
      return created(yield* repo.create(body.name))
    }),
  )
  // Plain Hyper routes & static shortcuts still run at native speed
  .get("/health", "OK")
```

### Incremental layers, typed errors & testing

```ts
import { hyperEffect } from "@hyper/effect"

const app = hyperEffect()
  .provide(Config.layer)
  .provide(Database.layer) // can depend on Config
  .catchTag("UserNotFound", 404)
  .get("/users/:id", ({ params }) => UserRepo.use((repo) => repo.findById(params.id)))

// Swap in mock Layers in tests without mutating `app`:
const testApp = app.withLayer(MockLayers)
```

### Effect middleware (single-fiber service provision)

```ts
import { effectMiddleware } from "@hyper/effect"
import { Effect } from "effect"

const withAuth = effectMiddleware<AuthService, CurrentUser>(({ req, next }) =>
  Effect.gen(function* () {
    const auth = yield* AuthService
    const user = yield* auth.verify(req.headers.get("authorization"))
    return yield* next().pipe(Effect.provideService(CurrentUser, user))
  }),
)
```

### Request-scoped services, streaming & OpenAPI

- `HyperRequest`, `HyperContext`, `HyperHandlerContext` — yieldable anywhere inside an Effect handler or service (`const req = yield* HyperRequest`).
- Direct `Effect` values — pass an `Effect` directly to `.get("/stats", TaskRepo.use((r) => r.stats()))` or `effectRoute.get("/stats").handle(eff)` without a wrapper function.
- `TaggedHttpError(tag, defaults)` & `HttpError` — yieldable Effect errors that carry HTTP `status`, `code`, `why`, and `fix`. Built-in Effect errors map automatically (`Schema.SchemaError` → 400, `Cause.NoSuchElementError` → 404, `Cause.TimeoutError` → 504, `Cause.IllegalArgumentError` → 400) and remain overridable via `.catchTag()`.
- `scoped: true` — opt into automatic per-request `Effect.scoped(...)` so handlers can use `Effect.acquireRelease` directly.
- `effectSchema(schema)` & `effectSchemaConverter` — Standard Schema + OpenAPI 3.1 JSON Schema projection via `Schema.toJsonSchemaDocument`.
- `effectStream(stream)` & `effectSse(stream)` — stream Effect `Stream`s with automatic fiber interruption on client disconnect.
- `effectHandler(fn, opts?)` & `effectRoute` — opt into Effect on individual routes without installing the app-wide plugin.
- `serveEffect(app, listenOpts?)` & `serverLayer(app, listenOpts?)` — scoped `Effect` server lifecycle (`Effect.acquireRelease` → graceful drain + `ManagedRuntime.dispose()`).

## Full Runnable Example

See [`apps/examples/effect`](https://github.com/pontusab/hyper/tree/main/apps/examples/effect) for a complete Task API demonstrating:

- Effect v4 `Context.Service` with inferred `make` + scoped `Layer`s (`TaskRepo` + `PubSub` live event bus, `AuthService`, deterministic `IdGenerator`)
- `Schema.TaggedError` domain errors + yieldable `TaggedHttpError` HTTP errors
- Modular Effect sub-apps (`hyperEffect<AuthService | TaskRepo>({ prefix: "/tasks" })`) sharing the parent app's `Layer` and `.withLayer()` test overrides
- Single-fiber `effectMiddleware` injecting `CurrentUser`
- Live Server-Sent Events (`effectSse(Stream.fromPubSub(...))`) with automatic disconnect cleanup
- Effect `Schema` validation + OpenAPI 3.1 projection (`effectSchemaConverter`)
- Pure Effect boot via `serverLayer(api, { port })` and Bun auto-serve via `export default api`

## Performance

- **Zero overhead when unused**: `@hyper/core` has zero dependency on `effect` and adds zero branches on the request hot path.
- **Zero-Promise synchronous fast path**: pure/sync Effects complete via `Effect.runForkWith(ctx)(eff)` + `fiber.pollUnsafe()` and return `Response` synchronously to `Bun.serve`.
- **Native interruption**: async Effects wire `req.signal` abort directly to `fiber.interruptUnsafe()`, cleanly running Effect finalizers on client disconnect.

## License

MIT
