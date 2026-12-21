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
import { hyperLog } from "@hyper/log"

export default new Hyper()
  .use(hyperLog({ service: "orders" }))
  .get("/health", ({ ctx }) => {
    ctx.log.event("health.check", { ok: true })
    return { ok: true }
  })
  .listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/log](https://hyperjs.ai/docs/packages/log)**.

## License

MIT
