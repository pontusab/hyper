# @hyper/ip-filter

Pre-compiled IPv4 & IPv6 CIDR allowlist and denylist middleware and plugin for Hyper.

## Install

```bash
bunx hyper add ip-filter
```

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { ipFilterPlugin } from "@hyper/ip-filter"

export default new Hyper()
  .use(
    ipFilterPlugin({
      allow: ["127.0.0.1", "10.0.0.0/8", "::1", "2001:db8::/32"],
      trustedProxies: 1,
    }),
  )
  .get("/internal", () => ok({ ok: true }))
```

## License

MIT
