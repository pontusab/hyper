import { describe, expect, test } from "bun:test"
import { expectTypeOf } from "expect-type"
import {
  Hyper,
  type Middleware,
  type TypedMiddleware,
  type TypedResponse,
  group,
  ok,
  route,
} from "../index.ts"

interface Tenant {
  readonly id: string
  readonly plan: "free" | "pro"
}

interface Actor {
  readonly userId: string
  readonly role: "member" | "admin"
}

function withTenant(
  tenant: Tenant,
): TypedMiddleware<
  TypedResponse<401, { readonly error: "missing_tenant" }>,
  { readonly tenant: Tenant }
> {
  return async ({ ctx, next }) => {
    ;(ctx as { tenant?: Tenant }).tenant = tenant
    return next()
  }
}

function withActor(
  actor: Actor,
): TypedMiddleware<TypedResponse<403, { readonly error: "forbidden" }>, { readonly actor: Actor }> {
  return async ({ ctx, next }) => {
    ;(ctx as { actor?: Actor }).actor = actor
    return next()
  }
}

const noopMw: Middleware = ({ next }) => next()

describe("TypedMiddleware<Errs, AddedCtx> context narrowing", () => {
  test("per-route { use } narrows ctx and stacks multiple typed + plain middleware", async () => {
    const app = new Hyper()
      .get("/tenant", { use: [withTenant({ id: "t_1", plan: "pro" })] }, ({ ctx }) => {
        const id: string = ctx.tenant.id
        const plan: "free" | "pro" = ctx.tenant.plan
        return { id, plan }
      })
      .get(
        "/stacked",
        {
          use: [
            noopMw,
            withTenant({ id: "t_2", plan: "free" }),
            withActor({ userId: "u_9", role: "admin" }),
          ],
        },
        ({ ctx }) => {
          const id: string = ctx.tenant.id
          const role: "member" | "admin" = ctx.actor.role
          return { id, role }
        },
      )
      .get("/public", ({ ctx }) => {
        // @ts-expect-error — tenant middleware is not applied to /public
        void ctx.tenant
        return { ok: true }
      })

    const r1 = await app.fetch(new Request("http://test/tenant"))
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ id: "t_1", plan: "pro" })

    const r2 = await app.fetch(new Request("http://test/stacked"))
    expect(r2.status).toBe(200)
    expect(await r2.json()).toEqual({ id: "t_2", role: "admin" })
  })

  test("app.use(mw) narrows route ctx without falsely exposing it to .derive()", async () => {
    const app = new Hyper()
      .use(withTenant({ id: "t_app", plan: "pro" }))
      .derive(({ ctx }) => {
        // @ts-expect-error — .derive() runs before middleware, so ctx.tenant is not populated yet
        void ctx.tenant
        return { traceId: "tr_1" }
      })
      .get("/info", ({ ctx }) => {
        const plan: "free" | "pro" = ctx.tenant.plan
        const traceId: string = ctx.traceId
        return { plan, traceId }
      })

    const res = await app.fetch(new Request("http://test/info"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ plan: "pro", traceId: "tr_1" })
  })

  test("group().guard() narrows downstream routes and scoped guard stays isolated", async () => {
    const api = group("/api")
      .guard({ use: [withTenant({ id: "t_grp", plan: "pro" })] })
      .get("/open", ({ ctx }) => {
        const id: string = ctx.tenant.id
        // @ts-expect-error — actor is only inside the scoped guard below
        void ctx.actor
        return { id }
      })
      .guard({ use: [withActor({ userId: "u_1", role: "admin" })] }, (g) =>
        g.get("/admin", ({ ctx }) => {
          const id: string = ctx.tenant.id
          const role: "member" | "admin" = ctx.actor.role
          return { id, role }
        }),
      )
      .get("/after-scope", ({ ctx }) => {
        const id: string = ctx.tenant.id
        // @ts-expect-error — scoped actor guard must NOT leak past its callback
        void ctx.actor
        return { id }
      })

    const app = new Hyper().use(api)

    const open = await app.fetch(new Request("http://test/api/open"))
    expect(await open.json()).toEqual({ id: "t_grp" })

    const admin = await app.fetch(new Request("http://test/api/admin"))
    expect(await admin.json()).toEqual({ id: "t_grp", role: "admin" })

    const after = await app.fetch(new Request("http://test/api/after-scope"))
    expect(await after.json()).toEqual({ id: "t_grp" })
  })

  test("route builder .use(mw) narrows handler ctx and preserves error contract", async () => {
    const getBilling = route
      .get("/billing")
      .use(withTenant({ id: "t_rb", plan: "pro" }))
      .use(withActor({ userId: "u_rb", role: "member" }))
      .handle(({ ctx }) => {
        const id: string = ctx.tenant.id
        const userId: string = ctx.actor.userId
        return ok({ id, userId })
      })

    const app = new Hyper().use(getBilling)
    const res = await app.fetch(new Request("http://test/billing"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: "t_rb", userId: "u_rb" })

    // Verify error contract from TypedMiddleware is still preserved on RouteMap:
    type BillingOut = NonNullable<(typeof app)["__hyperRoutes"]>["/billing"]["GET"]["output"]
    expectTypeOf<BillingOut>().toEqualTypeOf<
      | TypedResponse<200, { id: string; userId: string }>
      | TypedResponse<401, { readonly error: "missing_tenant" }>
      | TypedResponse<403, { readonly error: "forbidden" }>
    >()
  })

  test("later middleware overrides an existing ctx property with a narrower shape", async () => {
    const narrowAdmin: TypedMiddleware<
      never,
      { readonly actor: { readonly role: "admin" } }
    > = async ({ ctx, next }) => {
      ;(ctx as { actor?: { role: "admin" } }).actor = { role: "admin" }
      return next()
    }

    const app = new Hyper()
      .use(withActor({ userId: "u_1", role: "member" }))
      .get("/only-admin", { use: [narrowAdmin] }, ({ ctx }) => {
        const role: "admin" = ctx.actor.role
        return { role }
      })

    const res = await app.fetch(new Request("http://test/only-admin"))
    expect(await res.json()).toEqual({ role: "admin" })
  })

  test("Hyper.ws({ use }) narrows ctx inside WebSocket lifecycle callbacks", () => {
    const app = new Hyper().ws("/chat", {
      use: [withTenant({ id: "t_ws", plan: "pro" })],
      open({ ctx }) {
        const id: string = ctx.tenant.id
        void id
      },
      onMessage({ ctx }) {
        const plan: "free" | "pro" = ctx.tenant.plan
        void plan
      },
    })
    expect(app.routeList.length).toBe(1)
  })
})
