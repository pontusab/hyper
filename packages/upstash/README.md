# @hyper/upstash

Signed [Upstash](https://upstash.com) QStash HTTP job endpoints and Redis store adapters for `@hyper/rate-limit`, `@hyper/cache`, and `@hyper/idempotency`.

## Install

```bash
hyper add upstash
```

## Usage

```ts
import { cache } from "@hyper/cache"
import { Hyper } from "@hyper/core"
import { rateLimit } from "@hyper/rate-limit"
import { qstash, upstashCacheStore, upstashRateLimitStore } from "@hyper/upstash"
import { Ratelimit } from "@upstash/ratelimit"
import { Redis } from "@upstash/redis"

const redis = Redis.fromEnv()
const limiter = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(60, "1 m"),
})

export default new Hyper()
  .use(rateLimit({ limit: 60, window: "1m", store: upstashRateLimitStore(limiter) }))
  .use(cache({ maxAge: 30, store: upstashCacheStore(redis) }))
  .use(
    qstash<{ readonly userId: string }>({
      path: "/jobs/welcome",
      origin: "https://api.example.com",
      currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY!,
      nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY,
      async handle({ body, messageId }) {
        console.log("processing", messageId, body.userId)
      },
    }),
  )
  .get("/health", () => ({ ok: true }))
```
