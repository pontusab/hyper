import { describe, expect, test } from "bun:test"
import {
  Hyper,
  type HyperPlugin,
  app,
  decorate,
  defineEnv,
  derive,
  invoke,
  route,
  testApp,
  useEnv,
} from "../index.ts"
import { hasContextOverrides } from "../runtime/context.ts"
import type { StandardSchemaV1 } from "../schema/standard.ts"

const stringObjSchema = <T extends Record<string, string>>(): StandardSchemaV1<unknown, T> => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (v) => ({ value: v as T }),
  },
})

describe("standalone invoke() invariants", () => {
  test("accepts both HyperApp and Hyper builder with identical security headers and lifecycle hooks", async () => {
    const order: string[] = []
    const plugin: HyperPlugin = {
      name: "trace",
      request: {
        preRoute() {
          order.push("preRoute")
          return undefined
        },
        before() {
          order.push("before")
        },
        after() {
          order.push("after")
        },
        onResponse() {
          order.push("onResponse")
        },
      },
    }

    const r = route.get("/items/:id").handle(({ params }) => {
      order.push("handler")
      return { id: params.id }
    })

    const built = app({ routes: [r], plugins: [plugin], security: { headers: true } })
    const builder = new Hyper({ security: { headers: true } }).use(plugin).use(r)

    const resA = await invoke(built, { method: "GET", path: "/items/:id", params: { id: "42" } })
    const orderA = [...order]
    order.length = 0

    const resB = await invoke(builder, { method: "GET", path: "/items/:id", params: { id: "42" } })
    const orderB = [...order]
    order.length = 0

    const resC = await built.fetch(new Request("http://local/items/42"))
    const orderC = [...order]

    expect(orderA).toEqual(["preRoute", "before", "handler", "after", "onResponse"])
    expect(orderB).toEqual(orderA)
    expect(orderC).toEqual(orderA)
    expect(resA.status).toBe(200)
    expect(resB.status).toBe(200)
    expect(resC.status).toBe(200)
    expect(resA.headers.get("x-content-type-options")).toBe("nosniff")
    expect(resB.headers.get("x-frame-options")).toBe("DENY")
    expect(resA.data).toEqual({ id: "42" })
    expect(resB.data).toEqual({ id: "42" })
  })

  test("overlays ctx after decorate()/derive() without leaking to concurrent fetch() requests", async () => {
    const api = app({
      plugins: [decorate(() => ({ tenant: "base" })), derive(() => ({ role: "guest" }))],
      routes: [
        route.get("/whoami").handle(async ({ ctx }) => {
          // Deliberately yield so overlapping requests interleave on the event loop.
          await Bun.sleep(10)
          const c = ctx as Record<string, unknown>
          return { tenant: c.tenant, role: c.role, actor: c.actor ?? null }
        }),
      ],
    })

    const [privileged, unauth, privileged2] = await Promise.all([
      invoke(api, {
        method: "GET",
        path: "/whoami",
        ctx: { role: "admin", actor: "alice" },
      }),
      api.fetch(new Request("http://local/whoami")),
      invoke(api, {
        method: "GET",
        path: "/whoami",
        ctx: { actor: "bob" },
      }),
    ])

    expect(privileged.data).toEqual({ tenant: "base", role: "admin", actor: "alice" })
    expect(await unauth.json()).toEqual({ tenant: "base", role: "guest", actor: null })
    expect(privileged2.data).toEqual({ tenant: "base", role: "guest", actor: "bob" })
    expect(hasContextOverrides()).toBe(false)
  })

  test("clears ctx override cleanly when handlers throw synchronously or reject asynchronously", async () => {
    const api = app({
      routes: [
        route.get("/sync-boom").handle(() => {
          throw new Error("sync failure")
        }),
        route.get("/async-boom").handle(async () => {
          await Bun.sleep(2)
          throw new Error("async failure")
        }),
        route.get("/ok").handle(({ ctx }) => ({
          leaked: (ctx as Record<string, unknown>).secret ?? null,
        })),
      ],
    })

    const r1 = await invoke(api, { method: "GET", path: "/sync-boom", ctx: { secret: "s1" } })
    expect(r1.status).toBe(500)
    expect(hasContextOverrides()).toBe(false)

    const r2 = await invoke(api, { method: "GET", path: "/async-boom", ctx: { secret: "s2" } })
    expect(r2.status).toBe(500)
    expect(hasContextOverrides()).toBe(false)

    const r3 = await api.fetch(new Request("http://local/ok"))
    expect(await r3.json()).toEqual({ leaked: null })
  })
})

describe("resource cleanup and scoped plugins", () => {
  test("HyperApp supports `await using` via Symbol.asyncDispose", async () => {
    let disposed = 0
    {
      await using api = app({
        plugins: [
          {
            name: "cleanup",
            dispose() {
              disposed++
            },
          },
        ],
        routes: [route.get("/ping").handle(() => "pong")],
      })
      const res = await api.fetch(new Request("http://local/ping"))
      expect(await res.text()).toBe("pong")
      expect(disposed).toBe(0)
    }
    expect(disposed).toBe(1)
  })

  test("defineEnv() isolates AsyncLocalStorage across concurrent requests and fails closed on sub-app mount", async () => {
    const apiA = app({
      plugins: [
        defineEnv({
          schema: stringObjSchema<{ API_NAME: string }>(),
          source: { API_NAME: "alpha" },
        }),
      ],
      routes: [
        route.get("/env").handle(async () => {
          await Bun.sleep(5)
          return { name: useEnv<{ API_NAME: string }>().API_NAME }
        }),
      ],
    })
    const apiB = app({
      plugins: [
        defineEnv({
          schema: stringObjSchema<{ API_NAME: string }>(),
          source: { API_NAME: "beta" },
        }),
      ],
      routes: [
        route.get("/env").handle(async () => {
          await Bun.sleep(2)
          return { name: useEnv<{ API_NAME: string }>().API_NAME }
        }),
      ],
    })

    const [a, b] = await Promise.all([
      apiA.fetch(new Request("http://local/env")),
      apiB.fetch(new Request("http://local/env")),
    ])
    expect(await a.json()).toEqual({ name: "alpha" })
    expect(await b.json()).toEqual({ name: "beta" })

    const subWithEnv = new Hyper().use(
      defineEnv({ schema: stringObjSchema<{ X: string }>(), source: { X: "1" } }),
    )
    expect(() => new Hyper().use("/sub", subWithEnv)).toThrow(/root/i)
  })

  test("disposing a testApp() clone does not dispose the parent app's decorate() resources", async () => {
    const closed: number[] = []
    let nextId = 1
    const parent = app({
      plugins: [
        decorate(() => {
          const id = nextId++
          return {
            pool: {
              id,
              async [Symbol.asyncDispose]() {
                closed.push(id)
              },
            },
          }
        }),
      ],
      routes: [
        route.get("/id").handle(({ ctx }) => ({
          id: (ctx as unknown as { pool: { id: number } }).pool.id,
        })),
      ],
    })

    const r1 = await parent.fetch(new Request("http://local/id"))
    expect(await r1.json()).toEqual({ id: 1 })

    {
      await using clone = testApp(parent)
      const r2 = await clone.fetch(new Request("http://local/id"))
      expect(await r2.json()).toEqual({ id: 2 })
    }

    expect(closed).toEqual([2])
    await parent.dispose()
    expect(closed).toEqual([2, 1])
  })

  test("testApp({ env }) preserves process.env when base defineEnv() has no explicit source", async () => {
    const prev = process.env.HYPER_TEST_BASE_KEY
    process.env.HYPER_TEST_BASE_KEY = "from-process-env"
    try {
      const schema: StandardSchemaV1<unknown, { BASE: string; OVER: string }> = {
        "~standard": {
          version: 1,
          vendor: "test",
          validate(v) {
            const raw = v as Record<string, string | undefined>
            if (!raw.HYPER_TEST_BASE_KEY || !raw.HYPER_TEST_OVERRIDE) {
              return { issues: [{ message: "missing env" }] }
            }
            return { value: { BASE: raw.HYPER_TEST_BASE_KEY, OVER: raw.HYPER_TEST_OVERRIDE } }
          },
        },
      }
      const base = app({
        plugins: [defineEnv({ schema })],
        routes: [route.get("/env").handle(() => useEnv())],
      })
      await using clone = testApp(base, { env: { HYPER_TEST_OVERRIDE: "from-override" } })
      const res = await clone.fetch(new Request("http://local/env"))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ BASE: "from-process-env", OVER: "from-override" })
    } finally {
      if (prev === undefined) delete process.env.HYPER_TEST_BASE_KEY
      else process.env.HYPER_TEST_BASE_KEY = prev
    }
  })
})
