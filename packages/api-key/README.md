# @hyper/api-key

Constant-time API key & Bearer token authentication middleware for Hyper.

## Install

```bash
bunx hyper add api-key
```

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { apiKey } from "@hyper/api-key"

export default new Hyper()
  .use(
    apiKey({
      prefix: "sk_live_",
      verify: async (key) => lookupKeyInDb(key),
      cacheTtlMs: 30_000,
    }),
  )
  .get("/v1/models", ({ ctx }) => ok({ caller: ctx.apiKey?.id }))
```

## License

MIT
