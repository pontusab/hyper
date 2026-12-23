/**
 * @hyper/polar — Polar checkout, customer portal, and typed webhooks.
 *
 *   app.use(polar(client, { products: { pro: "<product id>" }, … }))
 *
 * Adds `GET /checkout/:product`, `GET /portal`, and `POST /webhooks/polar`, each only
 * when it's configured. Polar's API versions last about nine months, so the client and
 * `validateEvent` come from the version your app imports.
 */

import { type BillingCustomer, type BillingOptions, billing } from "@hyper/billing"
import type { Hyper } from "@hyper/core"
import { type WebhookEvent, type WebhookHandlers, webhookEvents } from "@hyper/webhook"

/** The parts of the Polar client used here. */
export interface PolarClient {
  readonly checkouts: {
    readonly create: (body: {
      products: string[]
      success_url?: string
      return_url?: string
      external_customer_id?: string
      customer_email?: string
      customer_name?: string
    }) => Promise<{ readonly url: string }>
  }
  readonly customerSessions: {
    readonly create: (body: {
      external_customer_id: string
      return_url?: string
    }) => Promise<{ readonly customer_portal_url: string }>
  }
}

export interface PolarCustomer extends BillingCustomer {
  readonly name?: string
}

export interface PolarConfig<E extends WebhookEvent> extends BillingOptions<string, PolarCustomer> {
  /** Where to go after paying. `{CHECKOUT_ID}` is replaced with the checkout's ID. */
  readonly successUrl?: string
  /** Where the back buttons in checkout and the portal lead. */
  readonly returnUrl?: string
  readonly webhook?: {
    /** Signing secret of the endpoint in Polar, or several while rotating. */
    readonly secret: string | readonly string[]
    /** `webhooks.validateEvent` from the same version as the client. */
    readonly validateEvent: (
      body: Uint8Array,
      headers: Record<string, string>,
      secret: string,
    ) => Promise<E>
    /** Handlers by event type. If one throws, Polar gets a `500` and sends the event again. */
    readonly on: NoInfer<WebhookHandlers<E>>
  }
}

const MIN_SECRET_LENGTH = 16

/** Routes for Polar. Add them with `.use()`, after your auth provider. */
export function polar<E extends WebhookEvent = WebhookEvent>(
  client: PolarClient,
  config: PolarConfig<E>,
): Hyper {
  const { successUrl, returnUrl, webhook, paths } = config

  const app = billing<string, PolarCustomer>(
    {
      async checkout(product, customer) {
        const checkout = await client.checkouts.create({
          products: [product],
          ...(successUrl !== undefined && { success_url: successUrl }),
          ...(returnUrl !== undefined && { return_url: returnUrl }),
          ...(customer && { external_customer_id: customer.id }),
          ...(customer?.email !== undefined && { customer_email: customer.email }),
          ...(customer?.name !== undefined && { customer_name: customer.name }),
        })
        return checkout.url
      },
      async portal({ id }) {
        const session = await client.customerSessions.create({
          external_customer_id: id,
          ...(returnUrl !== undefined && { return_url: returnUrl }),
        })
        return session.customer_portal_url
      },
    },
    config,
  )

  if (!webhook) return app
  const { secret, validateEvent, on } = webhook
  const secrets = typeof secret === "string" ? [secret] : secret
  if (
    !Array.isArray(secrets) ||
    secrets.length === 0 ||
    secrets.some((s) => typeof s !== "string" || s.length < MIN_SECRET_LENGTH)
  ) {
    throw new TypeError(
      "polar: `webhook.secret` is missing or too short. Why: anyone could forge events. " +
        "Fix: copy the endpoint's signing secret from Polar.",
    )
  }
  return app.use(
    webhookEvents<E>({
      path: paths?.webhook ?? "/webhooks/polar",
      on,
      async verify(body, headers) {
        const headerRecord = Object.fromEntries(headers)
        let lastError: unknown
        for (const s of secrets) {
          try {
            const event = await validateEvent(body, headerRecord, s)
            return { event, id: headers.get("webhook-id")! }
          } catch (e) {
            // The signature was fine, but the event is newer than the SDK. Rejecting it would
            // make Polar send it again.
            if (e instanceof Error && e.name === "PolarWebhookUnknownTypeError") return null
            lastError = e
          }
        }
        throw lastError
      },
    }),
  )
}
