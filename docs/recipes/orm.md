# ORM recipes

Hyper does not ship dedicated ORM packages. Create the client the way its own docs
say to, and put it on `ctx` with `.decorate()`. `@hyper/log` has helpers that log
query timing per request.

- [Drizzle](./drizzle.md)
- [Prisma](./prisma.md)
- [Bun.sql](./bun-sql.md)

## Your own repository

`wrapQueries` logs a `db.query` event for each method you call on an object:

```ts
import { Hyper, ok } from "@hyper/core"
import { type LogBuilder, log, wrapQueries } from "@hyper/log"

declare module "@hyper/core" {
  interface AppContext {
    log: LogBuilder
  }
}

const repo = {
  listUsers: async () => [{ id: "u1" }],
}

export default new Hyper()
  .use(log({ service: "api" }))
  .derive(({ ctx }) => ({ repo: wrapQueries(repo, () => ctx.log) }))
  .get("/users", async ({ ctx }) => ok(await ctx.repo.listUsers()))
  .listen(3000)
```
