# @hyper/billing

Checkout and customer portal routes, shared by Hyper's billing providers.

## Install

```bash
bunx hyper add billing
```

## Usage

```ts
import { billing } from "@hyper/billing"
import { Hyper } from "@hyper/core"

export default new Hyper().use(
  billing(
    {
      checkout: async (priceId: string, customer) => createCheckout(priceId, customer?.id),
      portal: async (customer) => findPortalUrl(customer.id), // null without an account
    },
    {
      products: { pro: "price_1" },
      customer: async ({ ctx }) => {
        const session = await ctx.auth.session()
        return session && { id: session.user.id, email: session.user.email }
      },
    },
  ),
)
```

See the [documentation](https://hyperjs.ai/docs/packages/billing) for all options.

## License

MIT
