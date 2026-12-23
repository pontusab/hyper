# @hyper/stripe

[Stripe](https://stripe.com) checkout, customer portal, and typed webhooks.

## Install

```bash
bunx hyper add stripe
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { stripe } from "@hyper/stripe"
import Stripe from "stripe"

const client = new Stripe(process.env.STRIPE_SECRET_KEY!)

export default new Hyper()
  // .use(betterAuth(auth)) or another provider goes first, so `ctx.auth` is there.
  .use(
    stripe(client, {
      products: { pro: { price: "price_123", mode: "subscription" } },
      successUrl: "https://example.com/welcome",
      returnUrl: "https://example.com/settings",
      customer: async ({ ctx }) => {
        const session = await ctx.auth.session()
        return session && { id: session.user.id, stripeId: session.user.stripeId }
      },
      webhook: {
        secret: process.env.STRIPE_WEBHOOK_SECRET!,
        on: {
          "checkout.session.completed": async (event) => {
            const { client_reference_id: userId, customer } = event.data.object
            await saveStripeId(userId, customer)
          },
          "customer.subscription.updated": async (event) => {
            const { metadata, status } = event.data.object
            await setPlan(metadata.user_id, status)
          },
        },
      },
    }),
  )
```

See the [documentation](https://hyperjs.ai/docs/packages/stripe) for all options.

## License

MIT
