import { describe, expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { authContext, requireSession } from "../index.ts"

interface Session {
  readonly user: { readonly id: string }
}

function setup() {
  let lookups = 0
  const key = {}
  const auth = authContext<Session>({
    key,
    lookup: async (req) => {
      lookups++
      const id = req.headers.get("authorization")
      return id ? { user: { id } } : null
    },
  })
  return { auth, key, lookups: () => lookups }
}

const as = (path: string, id?: string, init: RequestInit = {}): Request =>
  new Request(`http://local${path}`, { ...init, ...(id && { headers: { authorization: id } }) })

describe("@hyper/auth", () => {
  test("looks the session up only when asked, and once", async () => {
    const { auth, lookups } = setup()
    const app = new Hyper()
      .use(auth)
      .get("/public", () => ({ ok: true }))
      .get("/me", async ({ ctx }) => {
        await ctx.auth.session()
        return { id: (await ctx.auth.require()).user.id, current: ctx.auth.current?.user.id }
      })
    await app.fetch(as("/public", "ada"))
    expect(lookups()).toBe(0)
    const res = await app.fetch(as("/me", "ada"))
    expect(await res.json()).toEqual({ id: "ada", current: "ada" })
    expect(lookups()).toBe(1)
    expect((await app.fetch(as("/me"))).status).toBe(401)
  })

  test("requireSession guards a whole app, and an app mounted in it shares the lookup", async () => {
    const { auth, lookups } = setup()
    const team = new Hyper()
      .use(auth)
      .use(requireSession())
      .get("/team", async ({ ctx }) => ({ id: (await ctx.auth.require()).user.id }))
    const app = new Hyper().use(auth).use(team)
    expect((await app.fetch(as("/team"))).status).toBe(401)
    expect(lookups()).toBe(1)
    expect(await (await app.fetch(as("/team", "ada"))).json()).toEqual({ id: "ada" })
    expect(lookups()).toBe(2)
  })

  test("one request's session never reaches another", async () => {
    const { auth } = setup()
    const app = new Hyper().use(auth).get("/me", async ({ ctx }) => {
      await Bun.sleep(Math.random() * 5)
      return { id: (await ctx.auth.require()).user.id }
    })
    const ids = Array.from({ length: 30 }, (_, i) => `user-${i}`)
    const got = await Promise.all(
      ids.map(async (id) => ((await (await app.fetch(as("/me", id))).json()) as { id: string }).id),
    )
    expect(got).toEqual(ids)
  })

  test("fails closed: no provider is a 500, a failed lookup is a 500, falsy values are a 401", async () => {
    const bare = new Hyper().use(requireSession()).get("/x", () => ({ secret: true }))
    expect((await bare.fetch(as("/x", "ada"))).status).toBe(500)

    const broken = authContext({
      key: {},
      lookup: () => {
        throw new Error("auth server unreachable")
      },
    })
    const down = new Hyper()
      .use(broken)
      .use(requireSession())
      .get("/x", () => ({ secret: true }))
    expect((await down.fetch(as("/x", "ada"))).status).toBe(500)

    for (const value of [undefined, null, false, 0, ""]) {
      const falsy = authContext({ key: {}, lookup: () => value as unknown as null })
      const app = new Hyper()
        .use(falsy)
        .use(requireSession())
        .get("/x", () => ({ secret: true }))
      expect((await app.fetch(as("/x", "ada"))).status).toBe(401)
    }
  })

  test("preserves decorated ctx and prior routes when composed via .use(auth)", async () => {
    const { auth } = setup()
    const app = new Hyper()
      .decorate(() => ({ service: "auth-test" as const }))
      .get("/health", "ok")
      .use(auth)
      .get("/whoami", async ({ ctx }) => ({
        service: ctx.service,
        id: (await ctx.auth.require()).user.id,
      }))
    // Route map keeps both `/health` and `/whoami`
    type Routes = NonNullable<(typeof app)["__hyperRoutes"]>
    const _routeKeys: keyof Routes = "/health"
    const _routeKeys2: keyof Routes = "/whoami"
    void [_routeKeys, _routeKeys2]

    expect(await (await app.fetch(as("/whoami", "ada"))).json()).toEqual({
      service: "auth-test",
      id: "ada",
    })
  })
})
