# @hyper/polar

[Polar](https://polar.sh) checkout, customer portal, and typed webhooks.

## Install

```bash
bunx hyper add polar
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { polar } from "@hyper/polar"
import { createPolar, webhooks } from "@polar-sh/sdk/2026-10"

const client = createPolar({ accessToken: process.env.POLAR_ACCESS_TOKEN! })

export default new Hyper()
  // .use(betterAuth(auth)) or another provider goes first, so `ctx.auth` is there.
  .use(
    polar(client, {
      products: { pro: "<product id>" },
      successUrl: "https://example.com/welcome",
      customer: async ({ ctx }) => {
        const session = await ctx.auth.session()
        return session && { id: session.user.id, email: session.user.email }
      },
      webhook: {
        secret: process.env.POLAR_WEBHOOK_SECRET!,
        validateEvent: webhooks.validateEvent,
        on: {
          "customer.state_changed": async (event) => {
            const { external_id: userId, active_subscriptions } = event.data
            await setPlan(userId, active_subscriptions.length > 0)
          },
        },
      },
    }),
  )
```

See the [documentation](https://hyperjs.ai/docs/packages/polar) for all options.

## License

MIT
