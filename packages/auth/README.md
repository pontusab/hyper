# @hyper/auth

The session on `ctx.auth` and the guard for private routes, shared by Hyper's auth providers.

## Install

```bash
bunx hyper add auth
```

## Usage

```ts
import { authContext, requireSession } from "@hyper/auth"
import { Hyper } from "@hyper/core"

const sessions = {}

const auth = authContext<{ userId: string }>({
  key: sessions,
  lookup: async (req) => findSession(req.headers.get("cookie")), // null when signed out
})

export default new Hyper()
  .use(auth)
  .use(requireSession())
  .get("/me", async ({ ctx }) => ({ id: (await ctx.auth.require()).userId }))
```

See the [documentation](https://hyperjs.ai/docs/packages/auth) for all options.

## License

MIT
