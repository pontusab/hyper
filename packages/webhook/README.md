# @hyper/webhook

Zero-dependency HMAC webhook signature verification middleware for Hyper with built-in presets for **Stripe**, **GitHub**, **Slack**, **Standard Webhooks (Svix)**, and custom HMAC providers.

## Install

```bash
bunx hyper add webhook
```

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { webhookPlugin } from "@hyper/webhook"

export default new Hyper()
  .use(
    webhookPlugin({
      path: "/webhooks/stripe",
      provider: "stripe",
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
      toleranceSec: 300,
    }),
  )
  .post("/webhooks/stripe", ({ ctx }) => {
    const event = ctx.webhook?.json<{ type: string }>()
    return ok({ received: event?.type })
  })
```

## License

MIT
