import { describe, expect, spyOn, test } from "bun:test"
import { Hyper, app } from "@hyper/core"
import { TRPCError, initTRPC } from "@trpc/server"
import { z } from "zod"
import { trpcHandler, trpcToHyper } from "../index.ts"

const t = initTRPC.context<{ user?: string }>().create()
const signedIn = t.procedure.use(({ ctx, next }) => {
  if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED" })
  return next({ ctx: { user: ctx.user } })
})
const router = t.router({
  add: t.procedure
    .input(z.object({ a: z.number(), b: z.number().default(1) }))
    .query(({ input }) => input.a + input.b),
  users: t.router({
    me: signedIn.query(({ ctx }) => ctx.user),
    remove: t.procedure.mutation(() => {
      throw new Error("DELETE FROM users WHERE secret")
    }),
  }),
})

const mounted = (user?: string) =>
  new Hyper().post("/trpc/:proc", (c) =>
    trpcHandler(router, { createContext: () => ({ user }) })(c as never),
  )
const converted = () => app({ routes: trpcToHyper(router) as never })

async function call(target: { fetch: (r: Request) => any }, proc: string, input?: unknown) {
  const res: Response = await target.fetch(
    new Request(`http://local/trpc/${proc}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input }),
    }),
  )
  return { status: res.status, body: (await res.json()) as any }
}

describe.each([
  ["trpcHandler", mounted],
  ["trpcToHyper", converted],
] as const)("%s with @trpc/server", (_name, make) => {
  test("validates input and applies its defaults", async () => {
    expect(await call(make(), "add", { a: 2 })).toEqual({
      status: 200,
      body: { result: { data: 3 } },
    })
    expect(await call(make(), "add", { a: "2" })).toMatchObject({
      status: 400,
      body: { error: { code: "BAD_REQUEST" } },
    })
    expect((await call(make(), "add")).status).toBe(400)
  })

  test("runs middleware on nested procedures", async () => {
    expect(await call(make(), "users.me")).toMatchObject({
      status: 401,
      body: { error: { code: "UNAUTHORIZED" } },
    })
    expect((await call(make(), "users.nope")).status).toBe(404)
  })

  test("doesn't leak what went wrong inside", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      const out = await call(make(), "users.remove")
      expect(out.status).toBe(500)
      expect(JSON.stringify(out.body)).not.toContain("secret")
      expect(logged).toHaveBeenCalled()
    } finally {
      logged.mockRestore()
    }
  })
})

test("createContext() supplies the tRPC context", async () => {
  expect((await call(mounted("ada"), "users.me")).body).toEqual({ result: { data: "ada" } })
})
