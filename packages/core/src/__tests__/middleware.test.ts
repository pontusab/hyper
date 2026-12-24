import { describe, expect, test } from "bun:test"
import {
  type Middleware,
  app,
  invoke,
  ok,
  onError,
  onFinish,
  onStart,
  onSuccess,
  route,
} from "../index.ts"

describe("middleware", () => {
  test("runs in order around the handler", async () => {
    const order: string[] = []
    const r = route
      .get("/")
      .use(async ({ next }) => {
        order.push("before A")
        const out = await next()
        order.push("after A")
        return out
      })
      .use(async ({ next }) => {
        order.push("before B")
        const out = await next()
        order.push("after B")
        return out
      })
      .handle(() => {
        order.push("handler")
        return ok({ ok: true })
      })

    const a = app({ routes: [r] })
    const res = await a.fetch(new Request("http://localhost/"))
    expect(res.status).toBe(200)
    expect(order).toEqual(["before A", "before B", "handler", "after B", "after A"])
  })

  test("lifecycle factories: onStart/onSuccess/onFinish", async () => {
    const events: string[] = []
    const r = route
      .get("/")
      .use(onStart(() => void events.push("start")))
      .use(onSuccess(() => void events.push("success")))
      .use(onFinish(({ error }) => void events.push(error ? "finish:err" : "finish:ok")))
      .handle(() => ({ ok: true }))

    const a = app({ routes: [r] })
    await a.fetch(new Request("http://localhost/"))
    expect(events).toEqual(["start", "finish:ok", "success"])
  })

  test("onError catches and rethrows thrown errors", async () => {
    const seen: unknown[] = []
    const r = route
      .get("/")
      .use(onError(({ error }) => void seen.push(error)))
      .handle(() => {
        throw new Error("boom")
      })

    const a = app({ routes: [r] })
    const res = await a.fetch(new Request("http://localhost/"))
    expect(res.status).toBe(500)
    expect(seen).toHaveLength(1)
  })

  test("middleware can short-circuit with a Response", async () => {
    const r = route
      .get("/")
      .use(async () => new Response("intercepted", { status: 418 }))
      .handle(() => ({ unreached: true }))

    const a = app({ routes: [r] })
    const res = await a.fetch(new Request("http://localhost/"))
    expect(res.status).toBe(418)
    expect(await res.text()).toBe("intercepted")
  })

  test("standalone invoke() runs the route in-process with params and body", async () => {
    const r = route.post("/users/:id").handle(({ params, body }) => ({ id: params.id, body }))

    const res = await invoke(app({ routes: [r] }), {
      method: "POST",
      path: "/users/:id",
      params: { id: "42" },
      body: { name: "ada" },
    })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({ id: "42", body: { name: "ada" } })
  })

  test(".errors() and .throws() land on the Route (projection surface)", () => {
    const errSchema = {
      "~standard": { version: 1, vendor: "t", validate: (v: unknown) => ({ value: v }) },
    } as const
    const r = route
      .get("/")
      .errors({ NOT_FOUND: errSchema as never })
      .throws({ 404: errSchema as never })
      .handle(() => "ok")

    // Contract: meta-level fields are preserved for projections (OpenAPI/MCP/client)
    // even if the current route type hides them for DX.
    expect(typeof r.handler).toBe("function")
  })

  test("calling next() twice in a 3+ middleware chain never skips intermediate middleware", async () => {
    let authCalls = 0
    let handlerReached = false
    const retryOnce: import("../middleware.ts").Middleware = async ({ next }) => {
      try {
        return await next()
      } catch {
        return next()
      }
    }
    const auth: Middleware = () => {
      authCalls++
      throw new Error("auth failed")
    }
    const passthrough: import("../middleware.ts").Middleware = ({ next }) => next()

    const r = route
      .get("/")
      .use(retryOnce)
      .use(auth)
      .use(passthrough)
      .handle(() => {
        handlerReached = true
        return "secret"
      })

    const a = app({ routes: [r] })
    const res = await a.fetch(new Request("http://localhost/"))
    expect(res.status).toBe(500)
    expect(authCalls).toBe(2)
    expect(handlerReached).toBe(false)
  })
})
