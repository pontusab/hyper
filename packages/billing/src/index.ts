/**
 * @hyper/billing — checkout and customer portal routes.
 *
 * Providers such as `@hyper/stripe` and `@hyper/polar` build on it, so URLs, options, and
 * errors are the same whichever one you use.
 */

import { Hyper, HyperError, type RequestArgs, redirect } from "@hyper/core"

export interface BillingCustomer {
  /** Your own ID for the user. It comes back in webhooks. */
  readonly id: string
  readonly email?: string
}

/** Options every billing provider takes. */
export interface BillingOptions<P, C extends BillingCustomer> {
  /**
   * What can be bought, by the name used in the URL: `pro` is sold at `/checkout/pro`.
   * Other names are a `404`, so a caller can't pick a price you didn't list.
   */
  readonly products?: Readonly<Record<string, P>>
  /**
   * The signed-in user. Take it from the session, never from the URL or a header: it decides
   * whose billing `/portal` opens. Return `null` for a guest, who can check out but has no portal.
   */
  readonly customer?: (args: RequestArgs) => C | null | undefined | Promise<C | null | undefined>
  /** Change where the routes are. */
  readonly paths?: {
    /** Default: `/checkout`, followed by the product's name. */
    readonly checkout?: string
    /** Default: `/portal`. */
    readonly portal?: string
    /** Default: `/webhooks/<provider>`. */
    readonly webhook?: string
  }
}

export interface BillingProvider<P, C extends BillingCustomer> {
  /** Start a checkout and return its URL. */
  readonly checkout: (product: P, customer: C | null) => Promise<string>
  /** Open the customer's portal and return its URL, or `null` if they have no billing account. */
  readonly portal: (customer: C) => Promise<string | null>
}

/** Routes for a billing provider. Each is added only when it's configured. */
export function billing<P, C extends BillingCustomer>(
  provider: BillingProvider<P, C>,
  options: BillingOptions<P, C>,
): Hyper {
  const { products, customer, paths = {} } = options
  const app = new Hyper()
  const meta = { internal: true }

  if (products) {
    const byName = new Map(Object.entries(products))
    const base = (paths.checkout ?? "/checkout").replace(/\/+$/, "")
    app.get(`${base}/:product`, { meta }, async ({ req, ctx, params }) => {
      const product = byName.get(params.product)
      if (product === undefined) {
        throw new HyperError({ status: 404, code: "unknown_product", message: "No such product." })
      }
      return redirectTo(await provider.checkout(product, (await customer?.({ req, ctx })) || null))
    })
  }

  if (customer) {
    app.get(paths.portal ?? "/portal", { meta }, async ({ req, ctx }) => {
      const owner = await customer({ req, ctx })
      if (!owner?.id) {
        throw new HyperError({
          status: 401,
          code: "unauthenticated",
          message: "Sign in to manage billing.",
        })
      }
      const url = await provider.portal(owner)
      if (url === null) {
        throw new HyperError({
          status: 404,
          code: "no_billing_account",
          message: "There's no billing account yet.",
          fix: "Complete a checkout first.",
        })
      }
      return redirectTo(url)
    })
  }

  return app
}

/** The URL belongs to one customer, so nothing in between may keep it. */
function redirectTo(url: string): Response {
  const res = redirect(url, 303)
  res.headers.set("cache-control", "no-store")
  return res
}
