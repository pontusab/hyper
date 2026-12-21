# @hyper/circuit-breaker

Zero-allocation 3-state (`closed` → `open` → `half-open`) circuit breaker middleware and standalone executor for Hyper.

## Install

```bash
bunx hyper add circuit-breaker
```

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { circuitBreaker } from "@hyper/circuit-breaker"

export default new Hyper()
  .use(
    circuitBreaker({
      failureThreshold: 5,
      resetTimeoutMs: 30_000,
    }),
  )
  .get("/upstream", async () => ok(await fetchUpstream()))
```

## License

MIT
