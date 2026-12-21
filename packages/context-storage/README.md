# @hyper/context-storage

`AsyncLocalStorage`-backed request context propagation and UUIDv7 `X-Request-Id` middleware for Hyper.

## Install

```bash
bunx hyper add context-storage
```

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { contextStorage, getContext, getRequestId } from "@hyper/context-storage"

async function auditAction(action: string) {
  // Access request context anywhere in the async call stack without prop-drilling.
  const requestId = getRequestId()
  const ctx = getContext()
  return { action, requestId, hasCtx: Boolean(ctx) }
}

export default new Hyper()
  .use(contextStorage())
  .get("/audit", async () => ok(await auditAction("view")))
```

## License

MIT
