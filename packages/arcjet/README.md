# @hyper/arcjet

Protect Hyper routes with [Arcjet](https://arcjet.com) bot detection, shield WAF, and rate limiting wired to Hyper's `clientIp()`.

## Install

```bash
hyper add arcjet
```

## Usage

```ts
import arcjetBun, { detectBot, shield, tokenBucket } from "@arcjet/bun"
import { arcjet } from "@hyper/arcjet"
import { Hyper } from "@hyper/core"

const aj = arcjetBun({
  key: process.env.ARCJET_KEY!,
  rules: [
    shield({ mode: "LIVE" }),
    detectBot({ mode: "LIVE", allow: ["CATEGORY:SEARCH_ENGINE"] }),
    tokenBucket({ mode: "LIVE", refillRate: 5, interval: 10, capacity: 10 }),
  ],
})

export default new Hyper()
  .use(arcjet(aj, { props: () => ({ requested: 1 }) }))
  .get("/api/data", () => ({ ok: true }))
```
