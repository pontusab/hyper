import { afterAll, describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { Hyper } from "@hyper/core"
import * as current from "@polar-sh/sdk/2026-10"
import * as next from "@polar-sh/sdk/2027-01"
import { polar } from "../index.ts"

const requests: { path: string; body: unknown }[] = []
const api = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    requests.push({ path, body: await req.json() })
    return Response.json(
      { url: "https://polar.test/checkout", customer_portal_url: "https://polar.test/portal" },
      { status: 201 },
    )
  },
})
afterAll(() => api.stop(true))

const options = { accessToken: "polar_oat_x", baseUrl: `http://localhost:${api.port}` }
const SECRET = "polar_whs_0123456789abcdef"

function delivery(event: unknown, secret = SECRET): Request {
  const body = JSON.stringify(event)
  const ts = Math.floor(Date.now() / 1000)
  const sig = createHmac("sha256", secret).update(`msg_1.${ts}.${body}`).digest("base64")
  return new Request("http://local/webhooks/polar", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "webhook-id": "msg_1",
      "webhook-timestamp": String(ts),
      "webhook-signature": `v1,${sig}`,
    },
  })
}

describe("@hyper/polar", () => {
  // The component mustn't be tied to one API version, since Polar removes them.
  for (const [version, sdk] of [
    ["2026-10", current],
    ["2027-01", next as unknown as typeof current],
  ] as const) {
    test(`checkout, portal, and webhooks work with ${version}`, async () => {
      const seen: string[] = []
      const app = new Hyper().use(
        polar(sdk.createPolar(options), {
          products: { pro: "prod_1" },
          successUrl: "https://app.test/ok",
          customer: () => ({ id: "u1", email: "ada@example.com", name: "Ada" }),
          webhook: {
            secret: SECRET,
            validateEvent: sdk.webhooks.validateEvent,
            on: { "order.paid": (event, { id }) => void seen.push(`${id}:${event.data.id}`) },
          },
        }),
      )
      const checkout = await app.fetch(new Request("http://local/checkout/pro"))
      expect(checkout.headers.get("location")).toBe("https://polar.test/checkout")
      expect(requests.at(-1)!.body).toEqual({
        products: ["prod_1"],
        success_url: "https://app.test/ok",
        external_customer_id: "u1",
        customer_email: "ada@example.com",
        customer_name: "Ada",
      })
      const portal = await app.fetch(new Request("http://local/portal"))
      expect(portal.headers.get("location")).toBe("https://polar.test/portal")
      expect(requests.at(-1)!.body).toEqual({ external_customer_id: "u1" })

      expect((await app.fetch(delivery({ type: "order.paid", data: { id: "o1" } }))).status).toBe(
        200,
      )
      expect(seen).toEqual(["msg_1:o1"])
      const forged = delivery({ type: "order.paid", data: { id: "o2" } }, "another_secret_entirely")
      expect((await app.fetch(forged)).status).toBe(401)
      // Newer than the SDK: acknowledged, or Polar would keep sending it.
      expect((await app.fetch(delivery({ type: "brand.new", data: {} }))).status).toBe(200)
      // The same with a bad signature is still refused.
      expect(
        (await app.fetch(delivery({ type: "brand.new" }, "another_secret_entirely"))).status,
      ).toBe(401)
      expect(seen).toHaveLength(1)
    })
  }

  test("accepts any secret in a rotation list", async () => {
    const oldSecret = "polar_whs_old_0123456789abcdef"
    const seen: string[] = []
    const app = new Hyper().use(
      polar(current.createPolar(options), {
        webhook: {
          secret: [SECRET, oldSecret],
          validateEvent: current.webhooks.validateEvent,
          on: { "order.paid": (event) => void seen.push(event.data.id) },
        },
      }),
    )
    expect(
      (await app.fetch(delivery({ type: "order.paid", data: { id: "o_old" } }, oldSecret))).status,
    ).toBe(200)
    expect(seen).toEqual(["o_old"])
  })

  test("refuses to start with a missing secret", () => {
    for (const secret of [
      "",
      "short",
      [] as string[],
      [SECRET, "short"],
      undefined as unknown as string,
    ]) {
      expect(() =>
        polar(current.createPolar(options), {
          webhook: { secret, validateEvent: current.webhooks.validateEvent, on: {} },
        }),
      ).toThrow("webhook.secret")
    }
  })
})
