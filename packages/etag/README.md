# @hyper/etag

Ultra-fast `xxHash3` ETag generation and RFC 9110 `If-None-Match` → `304 Not Modified` middleware for Hyper.

## Install

```bash
bunx hyper add etag
```

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { etag } from "@hyper/etag"

export default new Hyper()
  .use(etag())
  .get("/config", () => ok({ version: 1, features: ["ai", "mcp"] }))
```

Use `@hyper/etag` when you want bandwidth savings (`304 Not Modified`) without server-side response caching (`@hyper/cache`).

## License

MIT
