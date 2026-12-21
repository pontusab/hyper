# @hyper/health

Kubernetes-grade `/healthz`, `/livez`, and `/readyz` probe plugin for Hyper with parallel dependency checks, per-check timeouts, probe-flood caching, and zero-downtime drain mode.

## Install

```bash
bunx hyper add health
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { healthPlugin } from "@hyper/health"

export default new Hyper().use(
  healthPlugin({
    cacheMs: 2_000,
    timeoutMs: 3_000,
    checks: {
      postgres: async () => {
        await db`SELECT 1`
      },
      redis: async () => {
        await redis.ping()
      },
    },
  }),
)
```

## License

MIT
