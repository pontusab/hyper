---
description: How to write idiomatic Hyper routes, plugins, middleware, and tests in this repo
globs:
  - src/hyper/**/*.ts
  - src/**/*.ts
alwaysApply: true
---

# Hyper rules

This project uses [Hyper](https://hyperjs.ai), a Bun-first API framework whose components live in `src/hyper/<component>/` and import via `@hyper/*`.

## Authoring routes

### Chain API (preferred for top-level apps)

```ts
import { Hyper, ok } from "@hyper/core"
import { z } from "zod"

export default new Hyper()
  .get("/health", "ok")
  .post("/users", { body: z.object({ name: z.string(), email: z.email() }) }, ({ body }) =>
    ok({ id: crypto.randomUUID(), ...body }),
  )
```

### Route builder (preferred for reusable route modules)

```ts
import { notFound, ok, route } from "@hyper/core"
import { z } from "zod"

const UserParams = z.object({ id: z.string() })

export const getUser = route
  .get("/users/:id")
  .params(UserParams)
  .handle(async ({ params, ctx }) => {
    const u = await ctx.store.get(params.id)
    if (!u) return notFound({ code: "user_not_found" })
    return ok(u)
  })
```

## Composing apps with `.use()`

`.use()` accepts sub-`Hyper` instances, `HyperApp`, `Route` / `Route[]`, plugins (`hyperLog()`, `corsPlugin()`, `staticPlugin()`, `timingPlugin()`, `webhookPlugin()`, `healthPlugin()`, `cronPlugin()`, `llmsTxtPlugin()`), and route middleware (`rateLimit()`, `apiKey()`, `basicAuth()`, `etag()`, `circuitBreaker()`, `contextStorage()`).

```ts
import { Hyper } from "@hyper/core"
import { corsPlugin } from "@hyper/cors"
import { hyperLog } from "@hyper/log"
import users from "./routes/users.ts"
import posts from "./routes/posts.ts"

export default new Hyper()
  .use(hyperLog({ service: "api" }))
  .use(corsPlugin({ origin: ["https://example.com"] }))
  .use(users)
  .use("/v1", posts)
```

## Decorating context

Use `.decorate()` for static services (DB pools, clients) and augment `AppContext`:

```ts
import { Hyper } from "@hyper/core"
import { db } from "./db.ts"

declare module "@hyper/core" {
  interface AppContext {
    readonly db: typeof db
  }
}

export default new Hyper().decorate(() => ({ db }))
```

## Response helpers & errors

Always return through helpers (`ok`, `created`, `accepted`, `noContent`, `badRequest`, `unauthorized`, `forbidden`, `notFound`, `conflict`, `unprocessable`, `tooManyRequests`, `redirect`, `html`, `text`, `sse`, `stream`, `file`) and throw typed errors with `createError()`:

```ts
import { createError } from "@hyper/core"

throw createError({ status: 409, code: "duplicate_email", message: "Email already in use" })
```

## Adding components

Use the `hyper` CLI to add capabilities rather than writing boilerplate by hand:

- Security: `hyper add auth-jwt api-key basic-auth session cors csp rate-limit ip-filter webhook`
- Performance: `hyper add static cache compress etag timing circuit-breaker idempotency msgpack`
- Operations & AI: `hyper add log otel health cron context-storage proxy openapi openapi-zod mcp dev-mcp llms-txt`

## Verification

Always run `bun check` and `bun test` after edits. Test routes directly against `app.fetch(new Request(...))` with zero network sockets:

```ts
import { describe, expect, test } from "bun:test"
import app from "../src/app.ts"

describe("users", () => {
  test("GET /users/:id", async () => {
    const res = await app.fetch(new Request("http://localhost/users/u1"))
    expect(res.status).toBe(200)
  })
})
```
