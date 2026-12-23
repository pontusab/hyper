/**
 * @hyper/stripe — Stripe checkout, customer portal, and typed webhooks.
 *
 *   app.use(stripe(client, { products: { pro: { price: "price_…", mode: "subscription" } }, … }))
 *
 * Adds `GET /checkout/:product`, `GET /portal`, and `POST /webhooks/stripe`, each only
 * when it's configured.
 */

import { type BillingCustomer, type BillingOptions, billing } from "@hyper/billing"
import type { Hyper } from "@hyper/core"
import { type WebhookHandlers, webhookEvents } from "@hyper/webhook"
import type Stripe from "stripe"

/** The parts of the Stripe client used here. */
export interface StripeClient {
  readonly checkout: { readonly sessions: Pick<Stripe["checkout"]["sessions"], "create"> }
  readonly billingPortal: { readonly sessions: Pick<Stripe["billingPortal"]["sessions"], "create"> }
  readonly webhooks: Pick<Stripe["webhooks"], "constructEventAsync">
}

export interface StripeProduct {
  /** Price ID, `price_…`. */
  readonly price: string
  readonly mode: "subscription" | "payment"
  /** Default: 1. */
  readonly quantity?: number
}

export interface StripeCustomer extends BillingCustomer {
  /**
   * The user's Stripe customer ID, `cus_…`. Save it from `checkout.session.completed`.
   * Without it there's no portal, and another checkout creates a second customer.
   */
  readonly stripeId?: string | null
}

export interface StripeConfig extends BillingOptions<StripeProduct, StripeCustomer> {
  /** Where to go after paying. `{CHECKOUT_SESSION_ID}` is replaced with the session's ID. */
  readonly successUrl?: string
  /** Where the back buttons in checkout and the portal lead. */
  readonly returnUrl?: string
  /** More options for every checkout, such as `{ automatic_tax: { enabled: true } }`. */
  readonly checkout?: Partial<Stripe.Checkout.SessionCreateParams>
  readonly webhook?: {
    /** Signing secret of the endpoint in Stripe (`whsec_…`), or several while rotating. */
    readonly secret: string | readonly string[]
    /** Handlers by event type. If one throws, Stripe gets a `500` and sends the event again. */
    readonly on: WebhookHandlers<Stripe.Event>
  }
}

/** Routes for Stripe. Add them with `.use()`, after your auth provider. */
export function stripe(client: StripeClient, config: StripeConfig): Hyper {
  const { products, successUrl, returnUrl, checkout: extra, webhook, paths } = config
  if (products && successUrl === undefined) {
    throw new TypeError("stripe: set `successUrl`. Stripe needs it to start a checkout.")
  }

  const app = billing<StripeProduct, StripeCustomer>(
    {
      async checkout({ price, mode, quantity = 1 }, customer) {
        const owner = customer && { user_id: customer.id }
        const session = await client.checkout.sessions.create({
          ...extra,
          mode,
          line_items: [{ price, quantity }],
          success_url: successUrl!,
          ...(returnUrl !== undefined && { cancel_url: returnUrl }),
          ...(customer && {
            client_reference_id: customer.id,
            metadata: { ...extra?.metadata, ...owner },
          }),
          // Subscription events don't include the checkout, so they need the user's ID too.
          ...(owner &&
            mode === "subscription" && {
              subscription_data: {
                ...extra?.subscription_data,
                metadata: { ...extra?.subscription_data?.metadata, ...owner },
              },
            }),
          ...(customer?.stripeId
            ? { customer: customer.stripeId }
            : {
                ...(customer?.email !== undefined && { customer_email: customer.email }),
                // Subscriptions always create one. The portal needs it for one-off payments too.
                ...(mode === "payment" && { customer_creation: "always" as const }),
              }),
        })
        if (!session.url) throw new Error("stripe: the checkout session has no URL")
        return session.url
      },
      async portal({ stripeId }) {
        if (!stripeId) return null
        const session = await client.billingPortal.sessions.create({
          customer: stripeId,
          ...(returnUrl !== undefined && { return_url: returnUrl }),
        })
        return session.url
      },
    },
    config,
  )

  if (!webhook) return app
  const { secret, on } = webhook
  const secrets = typeof secret === "string" ? [secret] : secret
  if (
    !Array.isArray(secrets) ||
    secrets.length === 0 ||
    secrets.some((s) => typeof s !== "string" || !/^whsec_.{16,}/.test(s))
  ) {
    throw new TypeError(
      "stripe: `webhook.secret` isn't a signing secret. Why: anyone could forge events. " +
        "Fix: copy the endpoint's signing secret from Stripe. It starts with `whsec_`.",
    )
  }
  return app.use(
    webhookEvents<Stripe.Event>({
      path: paths?.webhook ?? "/webhooks/stripe",
      on,
      async verify(body, headers) {
        const signature = headers.get("stripe-signature") ?? ""
        let lastError: unknown
        for (const s of secrets) {
          try {
            const event = await client.webhooks.constructEventAsync(body, signature, s)
            return { event, id: event.id }
          } catch (e) {
            lastError = e
          }
        }
        throw lastError
      },
    }),
  )
}
