# @hyper/cron

Zero-dependency cron job scheduler and plugin for Hyper with pre-compiled bitmask schedule matching, overlap protection, timezone support, and manual triggering.

## Install

```bash
bunx hyper add cron
```

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { cronPlugin } from "@hyper/cron"

export default new Hyper()
  .use(
    cronPlugin([
      {
        name: "cleanup-sessions",
        schedule: "*/15 * * * *",
        timezone: "UTC",
        run: async () => {
          await pruneExpiredSessions()
        },
      },
      {
        name: "heartbeat",
        schedule: "@every 30s",
        run: () => console.log("alive"),
      },
    ]),
  )
  .get("/jobs", ({ ctx }) => ok({ jobs: ctx.cron?.status() }))
```

## License

MIT
