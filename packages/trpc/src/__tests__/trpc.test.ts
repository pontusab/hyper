import { describe, expect, spyOn, test } from "bun:test"
import { app, invoke, middlewareTag, route } from "@hyper/core"
import { sharedCtxMiddleware, trpcHandler, trpcToHyper } from "../index.ts"

// A fake router matching the structural shape tRPC exposes.
function fakeRouter() {
  type Proc = ((args: { input: unknown; ctx: unknown }) => Promise<unknown>) & {
    _def: { type: string }
  }
  const hello = Object.assign(
    async ({ input }: { input: { name: string } }) => ({ greeting: `hi ${input.name}` }),
    { _def: { type: "query" } },
  ) as unknown as Proc
  const bump = Object.assign(
    async ({ input }: { input: { n: number } }) => ({ out: input.n + 1 }),
    { _def: { type: "mutation" } },
  ) as unknown as Proc
  return { _def: { procedures: { hello, bump } } }
}

/** Calls procedures the way @trpc/server v11 does: no `getRawInput`, no call. */
function v11Router() {
  const hello = Object.assign(
    async (opts: { getRawInput?: () => Promise<unknown>; path?: string; signal?: unknown }) => {
      if (!opts.getRawInput) throw new Error("This is a client-only function.")
      const input = (await opts.getRawInput()) as { name?: unknown } | undefined
      if (typeof input?.name !== "string") {
        throw Object.assign(new Error("name must be a string"), {
          name: "TRPCError",
          code: "BAD_REQUEST",
        })
      }
      return `${opts.path}: hi ${input.name}`
    },
    { _def: { type: "query" } },
  )
  return { _def: { procedures: { hello } } }
}

describe("tRPC v11 calling convention", () => {
  const routes = [
    ...trpcToHyper(v11Router(), { prefix: "/rpc" }),
    route
      .post("/trpc/:proc")
      .handle((c) =>
        trpcHandler(v11Router())({ req: c.req, params: c.params, ctx: c.ctx, body: c.body }),
      ),
  ]
  const post = (path: string, input: unknown) =>
    app({ routes }).fetch(
      new Request(`http://local${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input }),
      }),
    )

  test.each(["/rpc/hello", "/trpc/hello"])("%s runs the procedure", async (path) => {
    const res = await post(path, { name: "Ada" })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ result: { data: "hello: hi Ada" } })
  })

  test.each(["/rpc/hello", "/trpc/hello"])("%s maps tRPC error codes", async (path) => {
    const res = await post(path, { name: 1 })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: { code: "BAD_REQUEST", message: "name must be a string" },
    })
  })
})

describe("trpcToHyper", () => {
  test("emits one route per procedure", () => {
    const router = fakeRouter()
    const routes = trpcToHyper(router)
    expect(routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      "POST /trpc/bump",
      "POST /trpc/hello",
    ])
  })

  test("round-trips an input via the Hyper route", async () => {
    const router = fakeRouter()
    const routes = trpcToHyper(router, { prefix: "/trpc" })
    const a = app({ routes })
    const res = await invoke(a, {
      method: "POST",
      path: "/trpc/hello",
      body: { input: { name: "Ada" } },
    })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({ result: { data: { greeting: "hi Ada" } } })
  })
})

describe("trpcHandler (route-mounted)", () => {
  test("forwards to the correct procedure", async () => {
    const router = fakeRouter()
    const handler = trpcHandler(router)
    const r = route.post("/trpc/:proc").handle(async (c) =>
      handler({
        req: c.req,
        params: { proc: c.params.proc },
        ctx: c.ctx,
        body: c.body,
      }),
    )
    const a = app({ routes: [r] })
    const res = await invoke(a, {
      method: "POST",
      path: "/trpc/:proc",
      params: { proc: "bump" },
      body: { input: { n: 41 } },
    })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({ result: { data: { out: 42 } } })
  })

  test("returns NOT_FOUND for unknown proc", async () => {
    const router = fakeRouter()
    const handler = trpcHandler(router)
    const r = route.post("/trpc/:proc").handle(async (c) =>
      handler({
        req: c.req,
        params: { proc: c.params.proc },
        ctx: c.ctx,
        body: c.body,
      }),
    )
    const a = app({ routes: [r] })
    const res = await invoke(a, {
      method: "POST",
      path: "/trpc/:proc",
      params: { proc: "nope" },
      body: { input: {} },
    })
    expect(res.status).toBe(404)
  })
})

describe(".actionable() marker", () => {
  test("sets meta.action = true", () => {
    const r = route
      .post("/submit")
      .actionable()
      .handle(() => ({ ok: true }))
    const a = app({ routes: [r] })
    expect(a.routeList[0]!.meta.action).toBe(true)
  })
})

test("trpcHandler hides internal errors and inherited property names", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {})
  const boom = Object.assign(
    async () => {
      throw new Error("SELECT * FROM users WHERE token='s3cret'")
    },
    { _def: { type: "query" } },
  )
  const handler = trpcHandler({ _def: { procedures: { boom } } })
  const call = (proc: string) =>
    handler({ req: new Request("http://local/"), params: { proc }, ctx: {}, body: {} })
  const res = await call("boom")
  expect(res.status).toBe(500)
  expect(await res.text()).not.toContain("s3cret")
  expect(logged).toHaveBeenCalledTimes(1)
  expect((await call("toString")).status).toBe(404)
  logged.mockRestore()
})

test("trpcHandler and trpcToHyper reject non-TRPCError .code, prototype keys, and redact 5xx TRPCError messages", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {})
  try {
    const plainWithCode = Object.assign(
      async () => {
        throw Object.assign(new Error("postgres://user:pass@10.0.0.1/db"), {
          code: "BAD_REQUEST",
        })
      },
      { _def: { type: "query" } },
    )
    const protoCode = Object.assign(
      async () => {
        throw Object.assign(new Error("proto leak"), { name: "TRPCError", code: "toString" })
      },
      { _def: { type: "query" } },
    )
    const upstream5xx = Object.assign(
      async () => {
        throw Object.assign(new Error("http://10.0.0.2:8080/internal?token=s3cret"), {
          name: "TRPCError",
          code: "BAD_GATEWAY",
        })
      },
      { _def: { type: "query" } },
    )
    const nonStringMsg = Object.assign(
      async () => {
        const err = Object.assign(new Error(""), { name: "TRPCError", code: "CONFLICT" })
        ;(err as unknown as { message: unknown }).message = { secret: true }
        throw err
      },
      { _def: { type: "query" } },
    )

    const r = { _def: { procedures: { plainWithCode, protoCode, upstream5xx, nonStringMsg } } }
    const handler = trpcHandler(r)
    const callH = (proc: string) =>
      handler({ req: new Request("http://local/"), params: { proc }, ctx: {}, body: {} })

    const r1 = await callH("plainWithCode")
    expect(r1.status).toBe(500)
    const b1 = await r1.text()
    expect(b1).not.toContain("postgres://")
    expect(b1).toContain("Internal server error")

    const r2 = await callH("protoCode")
    expect(r2.status).toBe(500)
    expect(await r2.text()).not.toContain("proto leak")

    const r3 = await callH("upstream5xx")
    expect(r3.status).toBe(502)
    expect(await r3.json()).toEqual({ error: { code: "BAD_GATEWAY", message: "Bad gateway" } })

    const r4 = await callH("nonStringMsg")
    expect(r4.status).toBe(409)
    expect(await r4.json()).toEqual({ error: { code: "CONFLICT", message: "CONFLICT" } })

    // Verify trpcToHyper enforces the same guarantees.
    const a = app({ routes: trpcToHyper(r) })
    const post = (proc: string) =>
      a.fetch(
        new Request(`http://local/trpc/${proc}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
      )
    const h1 = await post("plainWithCode")
    expect(h1.status).toBe(500)
    expect(await h1.text()).not.toContain("postgres://")

    const h3 = await post("upstream5xx")
    expect(h3.status).toBe(502)
    expect(await h3.json()).toEqual({ error: { code: "BAD_GATEWAY", message: "Bad gateway" } })

    expect(logged).toHaveBeenCalled()
  } finally {
    logged.mockRestore()
  }
})

test("sharedCtxMiddleware is tagged and forwards to next()", async () => {
  const mw = sharedCtxMiddleware()
  expect(middlewareTag(mw)).toBe("@hyper/trpc")
  let called = false
  const res = await mw({
    req: new Request("http://local/"),
    ctx: {},
    next: async () => {
      called = true
      return new Response("ok")
    },
  } as never)
  expect(called).toBe(true)
  expect(res.status).toBe(200)
})
