# @hyper/proxy

Zero-buffering streaming HTTP reverse proxy and API gateway plugin for Hyper powered by Bun's native `fetch()`.

## Install

```bash
bunx hyper add proxy
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { proxyPlugin } from "@hyper/proxy"

export default new Hyper().use(
  proxyPlugin({
    prefix: "/api/billing",
    target: "https://billing.internal:8080",
    stripPrefix: true,
    timeoutMs: 10_000,
  }),
)
```

## License

MIT
