# Recipe: Drizzle ORM

Hyper stays out of your data layer. Use Drizzle directly and put the client on
`ctx`.

## Setup

```ts
import { Database } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import * as schema from "./schema.ts"

export const db = drizzle(new Database(process.env.DB_URL ?? "app.db"), { schema, logger: true })
```

`logger: true` is Drizzle's own query log. It prints the SQL and parameters of
every query, so leave it off in production if they can contain personal data.

## Context decoration

Expose the client on every request:

```ts
import { Hyper, notFound, ok } from "@hyper/core"
import { db } from "./db.ts"

export default new Hyper()
  .decorate(() => ({ db }))
  .get("/users/:id", async ({ ctx, params }) => {
    const user = await ctx.db.query.users.findFirst({
      where: (u, { eq }) => eq(u.id, params.id),
    })
    return user ? ok(user) : notFound({ code: "not_found" })
  })
  .listen(3000)
```

## Migrations

Keep migrations outside the request path. Drizzle's `drizzle-kit` CLI
owns schema; Hyper never touches it.

## Testing

Swap in an in-memory SQLite for isolated tests:

```ts
import { Database } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { Hyper } from "@hyper/core"

const testDb = drizzle(new Database(":memory:"))
const testApp = new Hyper().decorate(() => ({ db: testDb })) /* …routes… */
```
