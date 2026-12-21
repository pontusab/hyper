# @hyper/effect

Opt-in [Effect v4](https://effect.website) plugin for Hyper — direct `function*` route & middleware handlers, bottom-up service (`R`) & error (`E`) inference, zero-generic `effectProvide(Tag, fn)`, auto-typed `.catchTags()`, Effect `Schema` validation & zero-config OpenAPI 3.1/3.2 projection, streaming/SSE, and abort-driven fiber interruption, with **zero overhead when unused**.

## Install

```bash
bunx hyper add effect
bun add effect
```

Wires the alias `@hyper/effect` to `src/hyper/effect/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

### Direct `function*` handlers & bottom-up `R` / `E` inference

```ts
import { created, ok } from "@hyper/core"
import { hyperEffect } from "@hyper/effect"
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
    create: (name: string) => Effect.succeed({ id: "2", name }),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make)
}

const CreateUser = Schema.Struct({ name: Schema.NonEmptyString })

export default hyperEffect()
  // Static zero-overhead shortcut (native Bun fast path)
  .get("/health", "OK")
  .get("/users/:id", function* ({ params }) {
    const repo = yield* UserRepo
    return ok(yield* repo.findById(params.id))
  })
  .post("/users", { body: CreateUser }, function* ({ body }) {
    const repo = yield* UserRepo
    return created(yield* repo.create(body.name))
  })
  // Autocompletes `UserNotFound` and types `e` automatically — zero annotations!
  .catchTags({
    UserNotFound: (e) => ({
      status: 404,
      code: "user_not_found",
      message: `User ${e.id} was not found.`,
    }),
  })
  // Satisfies `UserRepo`; `.build()` / `.listen()` / `serveEffect()` fail at
  // compile time if any yielded service is missing!
  .provide(UserRepo.layer)
```

### Zero-generic context middleware (`effectProvide`) & modular sub-apps

```ts
import { effectProvide, hyperEffect } from "@hyper/effect"

// Both required services (`AuthService`) and provided tag (`CurrentUser`) are inferred!
export const requireAuth = effectProvide(CurrentUser, function* ({ req }) {
  const auth = yield* AuthService
  return yield* auth.verify(req.headers.get("authorization"))
})

// Modular sub-app — zero manual service or error annotations!
export const tasks = hyperEffect()
  .get("/", function* () {
    const repo = yield* TaskRepo
    return ok(yield* repo.list())
  })
  .use(requireAuth) // scopes auth + provides CurrentUser to all routes below
  .post("/", { body: CreateTaskBody }, function* ({ body }) {
    const repo = yield* TaskRepo
    const user = yield* CurrentUser
    return created(yield* repo.create({ ...body, ownerId: user.id }))
  })

// Swap mock Layers in tests without mutating `api` (works on sub-apps too!):
const testApp = tasks.withLayer(MockLayers)
```

### Request-scoped services, streaming & OpenAPI

- `HyperRequest`, `HyperContext`, `HyperHandlerContext` — yieldable anywhere inside an Effect handler or service (`const req = yield* HyperRequest`).
- Direct `Effect` values — pass an `Effect` directly to `.get("/stats", TaskRepo.use((r) => r.stats()))` or `effectRoute.get("/stats").handle(eff)`.
- `TaggedHttpError(tag, defaults)` & `HttpError` — yieldable Effect errors carrying HTTP `status`, `code`, `why`, and `fix`. Built-in Effect errors map automatically (`Schema.SchemaError` → 400, `Cause.NoSuchElementError` → 404, `Cause.TimeoutError` → 504, `Cause.IllegalArgumentError` → 400).
- `scoped: true` — opt into automatic per-request `Effect.scoped(...)` so handlers can use `Effect.acquireRelease` directly.
- `effectSchema(schema)` — Standard Schema + Standard JSON Schema v1 (`@hyper/openapi` generates OpenAPI 3.1 / 3.2 with zero extra converters).
- `effectStream(stream)` & `effectSse(stream)` — stream Effect `Stream`s with automatic fiber interruption on client disconnect.
- `effectMiddleware(fn)` — full before/after middleware wrapping `next()` in one fiber (accepts `function*` or `Effect`-returning fn).
- `effectHandler(fn, opts?)` & `effectRoute` — opt into Effect on individual routes without installing the app-wide plugin.
- `serveEffect(app, listenOpts?)` & `serverLayer(app, listenOpts?)` — scoped `Effect` server lifecycle (`Effect.acquireRelease` → graceful drain + `ManagedRuntime.dispose()`).

## Full Runnable Example

See [`apps/examples/effect`](https://github.com/pontusab/hyper/tree/main/apps/examples/effect) for a complete Task API demonstrating `function*` handlers, `effectProvide`, zero-annotation modular sub-apps, auto-typed `.catchTags()`, live PubSub SSE streaming, OpenAPI 3.2 projection, and deterministic `.withLayer()` tests.

## Performance

- **Zero overhead when unused**: `@hyper/core` has zero dependency on `effect` and adds zero branches on the request hot path.
- **Zero-Promise synchronous fast path**: pure/sync Effects complete via `Effect.runForkWith(ctx)(eff)` + `fiber.pollUnsafe()` and return `Response` synchronously to `Bun.serve`.
- **Single-registration generator wrapping**: `function*` handlers are wrapped once via `Effect.fnUntraced` at registration time.
- **Native interruption**: async Effects wire `req.signal` abort directly to `fiber.interruptUnsafe()`, cleanly running Effect finalizers on client disconnect.

## License

MIT
