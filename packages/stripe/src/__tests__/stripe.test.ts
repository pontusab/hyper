import { afterAll, describe, expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import Stripe from "stripe"
import { stripe, type StripeConfig } from "../index.ts"

const requests: { path: string; form: Record<string, string> }[] = []
const api = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    requests.push({ path, form: Object.fromEntries(new URLSearchParams(await req.text())) })
    return Response.json({ id: "s_1", url: `https://stripe.test${path}` })
  },
})
afterAll(() => api.stop(true))

const client = new Stripe("sk_test_x", {
  host: "localhost",
  port: api.port!,
  protocol: "http",
  telemetry: false,
})
const SECRET = "whsec_0123456789abcdef0123"
const get = (config: StripeConfig, path: string) =>
  new Hyper().use(stripe(client, config)).fetch(new Request(`http://local${path}`))

const products = {
  pro: { price: "price_pro", mode: "subscription" },
  book: { price: "price_book", mode: "payment", quantity: 2 },
} as const
const urls = { successUrl: "https://app.test/ok", returnUrl: "https://app.test/back" }

describe("@hyper/stripe", () => {
  test("starts a subscription tied to the user", async () => {
    const res = await get(
      {
        products,
        ...urls,
        checkout: { automatic_tax: { enabled: true }, subscription_data: { trial_period_days: 7 } },
        customer: () => ({ id: "u1", email: "ada@example.com" }),
      },
      "/checkout/pro",
    )
    expect(res.status).toBe(303)
    expect(res.headers.get("location")).toBe("https://stripe.test/v1/checkout/sessions")
    expect(requests.at(-1)!.form).toEqual({
      mode: "subscription",
      "line_items[0][price]": "price_pro",
      "line_items[0][quantity]": "1",
      success_url: urls.successUrl,
      cancel_url: urls.returnUrl,
      client_reference_id: "u1",
      "metadata[user_id]": "u1",
      "subscription_data[trial_period_days]": "7",
      "subscription_data[metadata][user_id]": "u1",
      "automatic_tax[enabled]": "true",
      customer_email: "ada@example.com",
    })
  })

  test("reuses the Stripe customer, and creates one for one-off payments", async () => {
    await get(
      { products, ...urls, customer: () => ({ id: "u1", email: "a@b.c", stripeId: "cus_1" }) },
      "/checkout/book",
    )
    expect(requests.at(-1)!.form).toMatchObject({
      customer: "cus_1",
      "line_items[0][quantity]": "2",
    })
    // Stripe refuses these together with `customer`.
    expect(requests.at(-1)!.form).not.toHaveProperty("customer_email")
    expect(requests.at(-1)!.form).not.toHaveProperty("customer_creation")

    await get({ products, ...urls }, "/checkout/book")
    expect(requests.at(-1)!.form).toMatchObject({ mode: "payment", customer_creation: "always" })
    expect(requests.at(-1)!.form).not.toHaveProperty("client_reference_id")
  })

  test("opens the portal only for a known Stripe customer", async () => {
    const ok = await get({ ...urls, customer: () => ({ id: "u1", stripeId: "cus_1" }) }, "/portal")
    expect(ok.headers.get("location")).toBe("https://stripe.test/v1/billing_portal/sessions")
    expect(requests.at(-1)!.form).toEqual({ customer: "cus_1", return_url: urls.returnUrl })
    const before = requests.length
    expect((await get({ customer: () => ({ id: "u1", stripeId: null }) }, "/portal")).status).toBe(
      404,
    )
    expect(requests.length).toBe(before)
  })

  test("verifies webhooks with Stripe's SDK and types the event", async () => {
    const seen: string[] = []
    const app = new Hyper().use(
      stripe(client, {
        webhook: {
          secret: SECRET,
          on: {
            "checkout.session.completed": (event, { id }) => {
              const session: Stripe.Checkout.Session = event.data.object
              seen.push(`${id}:${session.client_reference_id}`)
            },
          },
        },
      }),
    )
    const payload = JSON.stringify({
      id: "evt_1",
      object: "event",
      type: "checkout.session.completed",
      data: { object: { client_reference_id: "ü1" } },
    })
    const send = (signature: string, body = payload) =>
      app.fetch(
        new Request("http://local/webhooks/stripe", {
          method: "POST",
          body,
          headers: {
            "content-type": "application/json",
            "stripe-signature": signature,
            // Not signed by Stripe, so it mustn't become the delivery's ID.
            "webhook-id": "spoofed",
          },
        }),
      )
    const sign = (secret: string, timestamp?: number) =>
      client.webhooks.generateTestHeaderStringAsync({
        payload,
        secret,
        ...(timestamp !== undefined && { timestamp }),
      })
    expect((await send(await sign(SECRET))).status).toBe(200)
    expect(seen).toEqual(["evt_1:ü1"])

    expect((await send(await sign("whsec_someone_elses_secret"))).status).toBe(401)
    expect((await send(await sign(SECRET), payload.replace("evt_1", "evt_2"))).status).toBe(401)
    expect((await send(await sign(SECRET, Math.floor(Date.now() / 1000) - 3600))).status).toBe(401)
    expect((await send("")).status).toBe(401)
    expect(seen).toHaveLength(1)
  })

  test("accepts any secret in a rotation list", async () => {
    const oldSecret = "whsec_old_0123456789abcdef"
    const seen: string[] = []
    const app = new Hyper().use(
      stripe(client, {
        webhook: {
          secret: [SECRET, oldSecret],
          on: { "invoice.paid": (event) => void seen.push(event.id) },
        },
      }),
    )
    const payload = JSON.stringify({
      id: "evt_rot",
      object: "event",
      type: "invoice.paid",
      data: { object: {} },
    })
    const sig = await client.webhooks.generateTestHeaderStringAsync({ payload, secret: oldSecret })
    const res = await app.fetch(
      new Request("http://local/webhooks/stripe", {
        method: "POST",
        body: payload,
        headers: { "content-type": "application/json", "stripe-signature": sig },
      }),
    )
    expect(res.status).toBe(200)
    expect(seen).toEqual(["evt_rot"])
  })

  test("refuses to start with a missing secret or success URL", () => {
    for (const secret of [
      "",
      "whsec_",
      "sk_live_0123456789abcdef",
      [] as string[],
      [SECRET, "whsec_short"],
      undefined as unknown as string,
    ]) {
      expect(() => stripe(client, { webhook: { secret, on: {} } })).toThrow("webhook.secret")
    }
    expect(() => stripe(client, { products })).toThrow("successUrl")
  })
})
