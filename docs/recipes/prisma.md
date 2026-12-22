# Recipe: Prisma

```ts
import { PrismaClient } from "@prisma/client"

export const prisma = new PrismaClient()
```

Wire it into `.decorate()`:

```ts
import { Hyper } from "@hyper/core"
import { prisma } from "./prisma.ts"

export default new Hyper().decorate(() => ({ prisma })).listen(3000)
```

## Query timing

`prismaLogExtension` logs a `db.query` event with the model, operation, and
duration of each query. Pass the logger as a function, because `ctx.log` is set
after `.derive()` runs:

```ts
import { Hyper } from "@hyper/core"
import { type LogBuilder, log } from "@hyper/log"
import { prismaLogExtension } from "@hyper/log/prisma"
import { prisma } from "./prisma.ts"

declare module "@hyper/core" {
  interface AppContext {
    log: LogBuilder
  }
}

export default new Hyper()
  .use(log({ service: "api" }))
  .derive(({ ctx }) => ({ prisma: prisma.$extends(prismaLogExtension(() => ctx.log)) }))
  .listen(3000)
```

## Graceful shutdown

Prisma holds connections. Hyper's `Symbol.asyncDispose` pattern makes
shutdown tidy:

```ts
import { Hyper } from "@hyper/core"

export default new Hyper().decorate(() => ({
  prisma,
  [Symbol.asyncDispose]: () => prisma.$disconnect(),
}))
```
