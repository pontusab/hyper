# @hyper/clerk

Verify [Clerk](https://clerk.com) sessions, with the user and organization on `ctx.auth`.

## Install

```bash
bunx hyper add clerk
```

## Usage

```ts
import { createClerkClient } from "@clerk/backend"
import { clerk, requireSession } from "@hyper/clerk"
import { Hyper } from "@hyper/core"

const client = createClerkClient({
  secretKey: process.env.CLERK_SECRET_KEY!,
  publishableKey: process.env.CLERK_PUBLISHABLE_KEY!,
})

export default new Hyper()
  .use(clerk(client, { authorizedParties: ["https://example.com"] }))
  .use(requireSession())
  .get("/me", async ({ ctx }) => {
    const { userId, orgId } = await ctx.auth.require()
    return { userId, orgId }
  })
```

See the [documentation](https://hyperjs.ai/docs/packages/clerk) for all options.

## License

MIT
