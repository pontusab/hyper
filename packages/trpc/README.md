# @hyper/trpc

tRPC bridge — mount tRPC into Hyper, or convert a tRPC router into Hyper routes.

## Install

```bash
bunx hyper add trpc
```

Wires the alias `@hyper/trpc` to `src/hyper/trpc/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

Mount a tRPC router inside a Hyper app:

```ts
import { Hyper } from "@hyper/core"
import { trpcPlugin } from "@hyper/trpc"
import { appRouter } from "./trpc/router.ts"

export default new Hyper().use(trpcPlugin({ router: appRouter, prefix: "/trpc" })).listen(3000)
```

Or convert a Hyper app into a tRPC router:

```ts
import { toTrpcRouter } from "@hyper/trpc"
import { initTRPC } from "@trpc/server"
import app from "./app.ts"

const t = initTRPC.create()
export const trpcRouter = toTrpcRouter(app, { t })
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/trpc](https://hyperjs.ai/docs/packages/trpc)**.

## License

MIT
