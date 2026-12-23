import { afterAll, describe, expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { OpenFeature, TypedInMemoryProvider } from "@openfeature/server-sdk"
import { flags } from "../index.ts"

await OpenFeature.setProviderAndWait(
  new TypedInMemoryProvider({
    beta: {
      variants: { on: true, off: false },
      defaultVariant: "off",
      disabled: false,
      contextEvaluator: (ctx) => (ctx.targetingKey === "ada" ? "on" : "off"),
    },
    limits: { variants: { a: { rows: 10 } }, defaultVariant: "a", disabled: false },
    label: { variants: { a: "Buy" }, defaultVariant: "a", disabled: false },
    size: { variants: { a: 3 }, defaultVariant: "a", disabled: false },
  } as const),
)
afterAll(() => OpenFeature.close())

const get = async (app: { fetch: (r: Request) => Response | Promise<Response> }, user: string) =>
  (await app.fetch(new Request("http://local/", { headers: { "x-test-user": user } }))).json()

describe("@hyper/flags", () => {
  test("evaluates for the request's user, reading the context once", async () => {
    let reads = 0
    const app = new Hyper()
      .use(
        flags(OpenFeature, {
          context: async ({ req }) => {
            reads++
            return { targetingKey: req.headers.get("x-test-user")! }
          },
        }),
      )
      .get("/", async ({ ctx }) => ({
        beta: await ctx.flags!.boolean("beta", false),
        limits: await ctx.flags!.object("limits", { rows: 1 }),
        label: await ctx.flags!.string("label", "x"),
        size: await ctx.flags!.number("size", 1),
      }))
    const rest = { limits: { rows: 10 }, label: "Buy", size: 3 }
    expect(await get(app, "ada")).toEqual({ beta: true, ...rest })
    expect(reads).toBe(1)
    expect(await get(app, "bob")).toEqual({ beta: false, ...rest })
  })

  test("returns the default for a missing flag or the wrong type", async () => {
    const app = new Hyper().use(flags(OpenFeature)).get("/", async ({ ctx }) => ({
      missing: await ctx.flags!.boolean("nope", true),
      wrong: await ctx.flags!.boolean("label", true),
    }))
    expect(await get(app, "ada")).toEqual({ missing: true, wrong: true })
  })

  test("returns the default if the context callback throws", async () => {
    const app = new Hyper()
      .use(
        flags(OpenFeature, {
          context: () => {
            throw new Error("boom")
          },
        }),
      )
      .get("/", async ({ ctx }) => ({
        beta: await ctx.flags!.boolean("beta", false),
        label: await ctx.flags!.string("label", "fallback"),
      }))
    expect(await get(app, "ada")).toEqual({ beta: false, label: "fallback" })
  })
})
