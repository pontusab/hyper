# @hyper/basic-auth

Constant-time HTTP Basic Authentication middleware for Hyper.

## Install

```bash
bunx hyper add basic-auth
```

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { basicAuth } from "@hyper/basic-auth"

export default new Hyper()
  .use(
    basicAuth({
      username: "admin",
      password: process.env.ADMIN_PASSWORD!,
      realm: "Internal Metrics",
    }),
  )
  .get("/metrics", ({ ctx }) => ok({ viewer: ctx.basicUser }))
```

## License

MIT
