# @hyper/evlog

Native [evlog](https://www.evlog.dev) wide-event observability for Hyper.

## Install

```bash
hyper add evlog
```

## Usage

Pass `evlog.config.ts` directly — no `initLogger()`, `toLoggerConfig()`, `toMiddlewareOptions()`, or context generic boilerplate:

```ts
import { hyper } from "@hyper/core"
import { evlog, useLogger } from "@hyper/evlog"
import config from "./evlog.config"

function loadOrder(id: string) {
  useLogger().set({ order: { id, status: "paid" } })
  return { id, status: "paid" }
}

export default hyper()
  .use(evlog(config))
  .get("/orders/:id", ({ params, ctx }) => {
    ctx.log.set({ actor: { role: "member" } })
    return loadOrder(params.id)
  })
```

Or configure inline without a config file:

```ts
import { hyper } from "@hyper/core"
import { evlog } from "@hyper/evlog"
import { createAxiomDrain } from "evlog/axiom"

export default hyper()
  .use(evlog({ service: "orders-api", drain: createAxiomDrain() }))
  .get("/health", "ok")
```
