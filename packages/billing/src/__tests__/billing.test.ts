import { describe, expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { type BillingOptions, billing } from "../index.ts"

type Customer = { id: string; account?: string }
const calls: unknown[] = []
const app = (options: BillingOptions<string, Customer>) =>
  new Hyper().use(
    billing<string, Customer>(
      {
        checkout: async (product, customer) => {
          calls.push([product, customer])
          return "https://pay.example/c/1"
        },
        portal: async ({ account }) => (account ? `https://pay.example/p/${account}` : null),
      },
      options,
    ),
  )
const get = (path: string) => new Request(`http://local${path}`)

describe("@hyper/billing", () => {
  test("redirects to checkout without letting anything cache it", async () => {
    const res = await app({ products: { pro: "p_1" }, customer: () => ({ id: "u1" }) }).fetch(
      get("/checkout/pro"),
    )
    expect(res.status).toBe(303)
    expect(res.headers.get("location")).toBe("https://pay.example/c/1")
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(calls.at(-1)).toEqual(["p_1", { id: "u1" }])
  })

  test("sells only listed products", async () => {
    const shop = app({ products: { pro: "p_1" } })
    for (const name of ["p_1", "constructor", "__proto__", "toString"]) {
      expect((await shop.fetch(get(`/checkout/${name}`))).status).toBe(404)
    }
  })

  test("a guest can check out but has no portal", async () => {
    const shop = app({ products: { pro: "p_1" }, customer: () => null })
    expect((await shop.fetch(get("/checkout/pro"))).status).toBe(303)
    expect(calls.at(-1)).toEqual(["p_1", null])
    expect((await shop.fetch(get("/portal"))).status).toBe(401)
    expect((await app({ customer: () => ({ id: "" }) }).fetch(get("/portal"))).status).toBe(401)
  })

  test("the portal needs a billing account", async () => {
    const none = await app({ customer: () => ({ id: "u1" }) }).fetch(get("/portal"))
    expect(none.status).toBe(404)
    expect(await none.json()).toMatchObject({ error: { code: "no_billing_account" } })
    const some = await app({ customer: () => ({ id: "u1", account: "a1" }) }).fetch(get("/portal"))
    expect(some.headers.get("location")).toBe("https://pay.example/p/a1")
  })

  test("adds only the routes that are configured, at the paths you choose", async () => {
    expect((await app({}).fetch(get("/portal"))).status).toBe(404)
    const moved = app({ products: { pro: "p_1" }, paths: { checkout: "/buy/" } })
    expect((await moved.fetch(get("/buy/pro"))).status).toBe(303)
    expect((await moved.fetch(get("/checkout/pro"))).status).toBe(404)
  })
})
