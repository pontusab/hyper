# @hyper/timing

High-precision `Server-Timing` header plugin & middleware for Hyper powered by `Bun.nanoseconds()`.

## Install

```bash
bunx hyper add timing
```

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { timing } from "@hyper/timing"

export default new Hyper().use(timing({ crossOrigin: true })).get("/users", async ({ ctx }) => {
  const users = await ctx.timing?.measure("db", () => queryUsers(), "Postgres query")
  return ok({ users })
})
```

Inspect spans natively in Chrome, Safari, and Firefox DevTools under the Network → Timing tab.

## License

MIT
