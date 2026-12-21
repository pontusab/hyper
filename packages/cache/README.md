# @hyper/cache

SWR + ETag + stampede protection for Hyper routes.

## Install

```bash
bunx hyper add cache
```

Wires the alias `@hyper/cache` to `src/hyper/cache/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { cache } from "@hyper/cache"

export default new Hyper()
  .use(cache({ maxAgeMs: 60_000 }))
  .get("/feed", async () => ok(await loadFeed()))
  .listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/cache](https://hyperjs.ai/docs/packages/cache)**.

## License

MIT
