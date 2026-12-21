# @hyper/effect

Opt-in [Effect v4](https://effect.website) plugin for Hyper — direct `function*` handlers, zero-generic `effectProvide`, bottom-up service (`R`) & error (`E`) inference, auto-typed `.catchTags()`, Effect `Schema` OpenAPI 3.1/3.2 projection, streaming/SSE, and abort-driven fiber interruption.

## Install

```bash
bunx hyper add effect
bun add effect
```

Wires `@hyper/effect` to `src/hyper/effect/`. See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

```ts
import { ok } from "@hyper/core"
import { hyperEffect } from "@hyper/effect"

export default hyperEffect()
  .get("/health", "OK")
  .get("/users/:id", function* ({ params }) {
    const repo = yield* UserRepo
    return ok(yield* repo.findById(params.id))
  })
  .catchTags({
    UserNotFound: (e) => ({ status: 404, code: "user_not_found", message: `Missing ${e.id}` }),
  })
  .provide(UserRepo.layer)
```

See [`apps/examples/effect`](../../apps/examples/effect) for a complete runnable app.

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/effect](https://hyperjs.ai/docs/packages/effect)**.

## License

MIT
