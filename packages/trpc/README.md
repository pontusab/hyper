# @hyper/trpc

tRPC bridge: call a tRPC router from Hyper, or convert its procedures into Hyper routes.

## Install

```bash
bunx hyper add trpc
```

Wires the alias `@hyper/trpc` to `src/hyper/trpc/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

Call a tRPC router's procedures over plain JSON:

```ts
import { Hyper } from "@hyper/core"
import { trpcHandler } from "@hyper/trpc"
import { appRouter } from "./trpc/router.ts"

export default new Hyper().post("/trpc/:proc", trpcHandler(appRouter)).listen(3000)
```

`POST /trpc/users.list` takes `{ "input": … }` and returns `{ "result": { "data": … } }`.

Or turn each procedure into its own Hyper route:

```ts
import { Hyper } from "@hyper/core"
import { trpcToHyper } from "@hyper/trpc"
import { appRouter } from "./trpc/router.ts"

export default new Hyper().use(trpcToHyper(appRouter, { prefix: "/rpc" })).listen(3000)
```

These endpoints don't speak the tRPC client protocol. To keep existing tRPC clients working, see the [tRPC recipe](https://github.com/pontusab/hyper/blob/main/docs/recipes/trpc-bridge.md).

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/trpc](https://hyperjs.ai/docs/packages/trpc)**.

## License

MIT
