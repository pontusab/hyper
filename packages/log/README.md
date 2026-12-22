# @hyper/log

Wide-event structured logger for Hyper — the reference plugin.

One log event per request, attached to `ctx.log`. Pluggable drains (stdout, file, Axiom, memory, BYO). Secrets redacted by default.

## Install

```bash
bunx hyper add log
```

Wires the alias `@hyper/log` to `src/hyper/log/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

```ts
import { Hyper } from "@hyper/core"
import { type LogBuilder, log } from "@hyper/log"

declare module "@hyper/core" {
  interface AppContext {
    log: LogBuilder
  }
}

export default new Hyper()
  .use(log({ service: "orders" }))
  .get("/health", ({ ctx }) => {
    ctx.log.set({ check: "health" })
    return { ok: true }
  })
  .listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/log](https://hyperjs.ai/docs/packages/log)**.

## License

MIT
