# @hyper/rate-limit

Token-bucket rate limiting for Hyper. In-memory + pluggable stores.

## Install

```bash
bunx hyper add rate-limit
```

Wires the alias `@hyper/rate-limit` to `src/hyper/rate-limit/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

```ts
import { Hyper } from "@hyper/core"
import { authRateLimit, rateLimit } from "@hyper/rate-limit"

export default new Hyper()
  .use(rateLimit({ limit: 100, window: "1m" }))
  .use(authRateLimit())
  .listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/rate-limit](https://hyperjs.ai/docs/packages/rate-limit)**.

## License

MIT
