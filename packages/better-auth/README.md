# @hyper/better-auth

Serve [Better Auth](https://better-auth.com) from Hyper, with its typed session on `ctx.auth`.

## Install

```bash
bunx hyper add better-auth
```

## Usage

```ts
import { betterAuth, requireSession, withAuth } from "@hyper/better-auth"
import { Hyper } from "@hyper/core"
import { auth } from "./auth"

const account = new Hyper()
  .use(withAuth(auth))
  .use(requireSession())
  .get("/me", async ({ ctx }) => ({ user: (await ctx.auth.require()).user }))

export default new Hyper().use(betterAuth(auth)).use(account)
```

See the [documentation](https://hyperjs.ai/docs/packages/better-auth) for all options.

## License

MIT
