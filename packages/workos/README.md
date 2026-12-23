# @hyper/workos

Verify [WorkOS](https://workos.com) AuthKit sealed session cookies on `ctx.auth` and handle signed WorkOS webhooks.

## Install

```bash
hyper add workos
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { requireSession, workosAuth, workosWebhook } from "@hyper/workos"
import { WorkOS } from "@workos-inc/node"

const workos = new WorkOS(process.env.WORKOS_API_KEY!, {
  clientId: process.env.WORKOS_CLIENT_ID!,
})

export default new Hyper()
  .use(
    workosAuth(workos, {
      cookiePassword: process.env.WORKOS_COOKIE_PASSWORD!,
      autoRefresh: true,
    }),
  )
  .use(
    workosWebhook(workos, {
      secret: process.env.WORKOS_WEBHOOK_SECRET!,
      on: {
        "user.created"(event) {
          console.log(event.data.id, event.data.email)
        },
      },
    }),
  )
  .use(requireSession())
  .get("/me", async ({ ctx }) => {
    const { user, organizationId, role } = await ctx.auth.require()
    return { id: user.id, organizationId, role }
  })
```
