import { describe, expect, test } from "bun:test"
import {
  Hyper,
  type Middleware,
  app,
  clientIp,
  group,
  ok,
  route,
  tagMiddleware,
  testApp,
} from "@hyper/core"
import { Cause, Context, Data, Effect, Layer, Schema, Stream } from "effect"
import {
  EffectRuntimeHolder,
  HTTP_ERROR_BRAND,
  HttpError,
  effectMiddleware,
  effectPlugin,
  effectProvide,
  effectRoute,
  effectSse,
  effectStream,
  hyperEffect,
  toStandardSchema,
} from "../index.ts"

class Tenant extends Context.Service<Tenant, { readonly id: string }>()("reg/Tenant") {}
class Repo extends Context.Service<Repo, { readonly label: string }>()("reg/Repo") {}
class SubOnlyErr extends Data.TaggedError("SubOnlyErr")<{ readonly info: string }> {}
class ParentOnlyErr extends Data.TaggedError("ParentOnlyErr")<{ readonly info: string }> {}
class RouteOnlyErr extends Data.TaggedError("RouteOnlyErr")<{ readonly info: string }> {}
class FlakyErr extends Data.TaggedError("FlakyErr")<{ readonly attempt: number }> {}

describe("@hyper/effect — security & correctness regressions", () => {
  test("EffectHyper.fetch forwards server argument so clientIp() works under Bun.serve / export default", async () => {
    const api = hyperEffect().get("/ip", ({ req }) => Effect.succeed({ ip: clientIp(req) }))
    const req = new Request("http://local/ip")
    const fakeServer = {
      requestIP: (r: Request) =>
        r === req ? { address: "203.0.113.42", family: "IPv4", port: 54321 } : null,
    }
    const res = await api.fetch(req, fakeServer)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ip: "203.0.113.42" })
  })

  test("EffectHyper middleware covers EVERY route registration path and propagates middlewareTags", async () => {
    const authGuard = tagMiddleware(
      effectProvide(Tenant, function* ({ req }) {
        const tenant = req.headers.get("x-tenant")
        if (!tenant) {
          return yield* new HttpError({
            status: 401,
            code: "unauthorized",
            message: "Missing tenant header.",
          })
        }
        return { id: tenant }
      }),
      "@hyper/auth",
    )

    const plainSub = new Hyper({ prefix: "/sub" })
      .get("/static", "sub-static-secret")
      .get("/dyn", () => ok({ from: "plain-sub" }))

    const er = effectRoute.get("/from-er").handle(function* () {
      const tenant = yield* Tenant
      return ok({ from: "effectRoute", tenant: tenant.id })
    })

    const arrRoute = route.get("/from-arr").handle(() => ok({ from: "array" }))
    const grp = group("/from-grp").add(route.get("/item").handle(() => ok({ from: "group" })))
    const ns = {
      nested: {
        item: route.get("/from-ns").handle(() => ok({ from: "namespace" })),
      },
    }

    const api = hyperEffect()
      .use(authGuard)
      .use(er)
      .use([arrRoute])
      .use(grp)
      .use("/mounted", plainSub)
      .use(ns)
      .router({
        nested: {
          item: route.get("/from-router").handle(() => ok({ from: "router" })),
        },
      })

    const built = api.build()

    // Every single route must surface "@hyper/auth" in middlewareTags for security/MCP audits
    expect(built.routeList.length).toBe(7)
    for (const r of built.routeList) {
      expect(r.middlewareTags).toContain("@hyper/auth")
    }

    const paths = [
      "/from-er",
      "/from-arr",
      "/from-grp/item",
      "/mounted/sub/static",
      "/mounted/sub/dyn",
      "/from-ns",
      "/from-router",
    ]

    for (const p of paths) {
      const denied = await built.fetch(new Request(`http://local${p}`))
      expect(denied.status).toBe(401)

      const allowed = await built.fetch(
        new Request(`http://local${p}`, { headers: { "x-tenant": "acme" } }),
      )
      expect(allowed.status).toBe(200)
    }

    const erBody = await (
      await built.fetch(new Request("http://local/from-er", { headers: { "x-tenant": "acme" } }))
    ).json()
    expect(erBody).toEqual({ from: "effectRoute", tenant: "acme" })
  })

  test("preserves exact registration order when interleaving plain and Effect middleware (app-level, per-route, effectRoute)", async () => {
    const trace: string[] = []

    const plain = (name: string): Middleware =>
      tagMiddleware(async ({ next }) => {
        trace.push(`${name}:in`)
        const res = await next()
        trace.push(`${name}:out`)
        return res
      }, `plain:${name}`)

    const eff = (name: string) =>
      tagMiddleware(
        effectMiddleware(function* ({ next }) {
          trace.push(`${name}:in`)
          const res = yield* next()
          trace.push(`${name}:out`)
          return res
        }),
        `eff:${name}`,
      )

    const provideTenant = tagMiddleware(
      effectProvide(Tenant, () => {
        trace.push("provide:in")
        return Effect.succeed({ id: "t_1" })
      }),
      "eff:provide",
    )

    const standalone = effectRoute
      .get("/er-order")
      .use(eff("er1"))
      .use(plain("er2"))
      .use(eff("er3"))
      .handle(() => {
        trace.push("er:handler")
        return Effect.succeed(ok({ ok: true }))
      })

    const api = hyperEffect()
      .use(plain("p1"))
      .use(provideTenant)
      .use(plain("p2"))
      .use(eff("e2"))
      .get("/app-order", { use: [plain("r1"), eff("r2")] }, function* () {
        const tenant = yield* Tenant
        trace.push(`handler:${tenant.id}`)
        return ok({ tenant: tenant.id })
      })

    const built = api.build()
    const appRoute = built.routeList.find((r) => r.path === "/app-order")
    expect(appRoute?.middlewareTags).toEqual([
      "plain:p1",
      "eff:provide",
      "plain:p2",
      "eff:e2",
      "plain:r1",
      "eff:r2",
    ])

    const r1 = await built.fetch(new Request("http://local/app-order"))
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ tenant: "t_1" })
    expect(trace).toEqual([
      "p1:in",
      "provide:in",
      "p2:in",
      "e2:in",
      "r1:in",
      "r2:in",
      "handler:t_1",
      "r2:out",
      "r1:out",
      "e2:out",
      "p2:out",
      "p1:out",
    ])

    trace.length = 0
    expect(standalone.middlewareTags).toEqual(["eff:er1", "plain:er2", "eff:er3"])
    const plainParent = new Hyper().use(standalone)
    const r2 = await plainParent.fetch(new Request("http://local/er-order"))
    expect(r2.status).toBe(200)
    expect(trace).toEqual([
      "er1:in",
      "er2:in",
      "er3:in",
      "er:handler",
      "er3:out",
      "er2:out",
      "er1:out",
    ])
  })

  test("fail-closed sub-app mounting rejects root-only config and preserves scoped decorate/derive/hooks/dispose", async () => {
    const subWithEnv = hyperEffect()
      .env({ schema: Schema.Struct({ FOO: Schema.String }), source: { FOO: "bar" } })
      .get("/x", () => ok({ ok: true }))
    expect(() => hyperEffect().use("/sub", subWithEnv)).toThrow(/root/i)

    const subWithSecurity = hyperEffect({ security: { bodyLimitBytes: 1024 } }).get("/x", () =>
      ok({ ok: true }),
    )
    expect(() => hyperEffect().use("/sub", subWithSecurity)).toThrow(/security/i)

    const subWithFormatError = hyperEffect({
      formatError: () => new Response("custom", { status: 500 }),
    }).get("/x", () => ok({ ok: true }))
    expect(() => hyperEffect().use("/sub", subWithFormatError)).toThrow(/formatError/i)

    const subWithWs = hyperEffect({ websocket: { maxPayloadLength: 1024 } }).get("/x", () =>
      ok({ ok: true }),
    )
    expect(() => hyperEffect().use("/sub", subWithWs)).toThrow(/websocket/i)

    const subWithRootPlugin = hyperEffect()
      .plugin({
        name: "root-only-guard",
        scope: "root",
        request: { preRoute: () => undefined },
      })
      .get("/x", () => ok({ ok: true }))
    expect(() => hyperEffect().use("/sub", subWithRootPlugin)).toThrow(/root-only-guard/i)

    // Scoped decorate(), derive(), request.before/after/onError, and dispose MUST be preserved
    const hookLog: string[] = []
    let disposed = false
    const scopedSub = hyperEffect()
      .decorate(() => ({ decorated: "sub-boot" }))
      .derive(({ req }) => ({ derived: req.headers.get("x-d") ?? "none" }))
      .plugin({
        name: "sub-scoped",
        request: {
          before: () => {
            hookLog.push("before")
          },
          after: () => {
            hookLog.push("after")
          },
        },
        dispose: () => {
          disposed = true
        },
      })
      .get("/info", function* ({ ctx }) {
        const repo = yield* Repo
        return ok({ decorated: ctx.decorated, derived: ctx.derived, repo: repo.label })
      })

    const parent = hyperEffect({ layer: Layer.succeed(Repo, { label: "parent-repo" }) }).use(
      "/scoped",
      scopedSub,
    )

    const res = await parent.fetch(
      new Request("http://local/scoped/info", { headers: { "x-d": "req-val" } }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      decorated: "sub-boot",
      derived: "req-val",
      repo: "parent-repo",
    })
    expect(hookLog).toEqual(["before", "after"])

    await parent.close()
    expect(disposed).toBe(true)
  })

  test("mounted EffectHyper sub-app error mappers stay scoped to sub-app routes and never leak to parent siblings", async () => {
    const sub = hyperEffect()
      .catchTag("SubOnlyErr", (e: SubOnlyErr) => ({
        status: 418,
        code: "sub_teapot",
        message: `sub:${e.info}`,
      }))
      .catchError((err) => {
        if (err instanceof Error && err.message === "sub-fallback") {
          return { status: 422, code: "sub_fallback", message: "handled-by-sub" }
        }
        return undefined
      })
      .catchDefect((d) => {
        if (d instanceof Error && d.message === "sub-defect") {
          return { status: 503, code: "sub_defect", message: "sub-defect-mapped" }
        }
        return undefined
      })
      .get("/sub-err", () => Effect.fail(new SubOnlyErr({ info: "inside" })))
      .get("/parent-err", () => Effect.fail(new ParentOnlyErr({ info: "from-sub" })))
      .get("/sub-on-err", () => Effect.fail(new Error("sub-fallback")))
      .get("/sub-defect", () => Effect.die(new Error("sub-defect")))

    const parent = hyperEffect()
      .use("/sub", sub)
      .catchTag("ParentOnlyErr", (e: ParentOnlyErr) => ({
        status: 404,
        code: "parent_not_found",
        message: `parent:${e.info}`,
      }))
      .get("/sibling-err", () => Effect.fail(new SubOnlyErr({ info: "outside" })))
      .get("/sibling-on-err", () => Effect.fail(new Error("sub-fallback")))
      .get("/sibling-defect", () => Effect.die(new Error("sub-defect")))

    // Sub-app routes see BOTH sub mappers and parent mappers
    const rSub = await parent.fetch(new Request("http://local/sub/sub-err"))
    expect(rSub.status).toBe(418)
    expect((await rSub.json()).error.message).toBe("sub:inside")

    const rParentInSub = await parent.fetch(new Request("http://local/sub/parent-err"))
    expect(rParentInSub.status).toBe(404)
    expect((await rParentInSub.json()).error.message).toBe("parent:from-sub")

    const rSubFallback = await parent.fetch(new Request("http://local/sub/sub-on-err"))
    expect(rSubFallback.status).toBe(422)

    const rSubDefect = await parent.fetch(new Request("http://local/sub/sub-defect"))
    expect(rSubDefect.status).toBe(503)

    // Parent sibling routes MUST NOT inherit sub-app mappers
    const rSiblingErr = await parent.fetch(new Request("http://local/sibling-err"))
    expect(rSiblingErr.status).toBe(500)

    const rSiblingFallback = await parent.fetch(new Request("http://local/sibling-on-err"))
    expect(rSiblingFallback.status).toBe(500)

    const rSiblingDefect = await parent.fetch(new Request("http://local/sibling-defect"))
    expect(rSiblingDefect.status).toBe(500)
  })

  test("EffectHyper.test(), testApp(effectHyper), and testApp(app({ plugins: [effectPlugin] })) isolate ManagedRuntime disposal", async () => {
    const makeTrackedLayer = (released: number[]) => {
      let nextId = 1
      return Layer.effect(
        Repo,
        Effect.acquireRelease(
          Effect.sync(() => {
            const id = nextId++
            return { label: `instance-${id}` }
          }),
          (repo) =>
            Effect.sync(() => {
              released.push(Number(repo.label.split("-")[1]))
            }),
        ),
      )
    }

    // 1. EffectHyper.test()
    {
      const released: number[] = []
      const prod = hyperEffect({ layer: makeTrackedLayer(released) }).get("/id", function* () {
        const repo = yield* Repo
        return ok({ label: repo.label })
      })

      expect(await (await prod.fetch(new Request("http://local/id"))).json()).toEqual({
        label: "instance-1",
      })

      {
        await using clone = prod.test()
        expect(await (await clone.fetch(new Request("http://local/id"))).json()).toEqual({
          label: "instance-2",
        })
      }

      expect(released).toEqual([2])
      // Parent runtime is still alive!
      expect(await (await prod.fetch(new Request("http://local/id"))).json()).toEqual({
        label: "instance-1",
      })
      await prod.close()
      expect(released).toEqual([2, 1])
    }

    // 2. testApp(effectHyper)
    {
      const released: number[] = []
      const prod = hyperEffect({ layer: makeTrackedLayer(released) }).get("/id", function* () {
        const repo = yield* Repo
        return ok({ label: repo.label })
      })

      expect(await (await prod.fetch(new Request("http://local/id"))).json()).toEqual({
        label: "instance-1",
      })

      {
        await using clone = testApp(prod)
        expect(await (await clone.fetch(new Request("http://local/id"))).json()).toEqual({
          label: "instance-2",
        })
      }

      expect(released).toEqual([2])
      expect(await (await prod.fetch(new Request("http://local/id"))).json()).toEqual({
        label: "instance-1",
      })
      await prod.close()
      expect(released).toEqual([2, 1])
    }

    // 3. app({ routes, plugins: [effectPlugin()] }) cloned via testApp()
    {
      const released: number[] = []
      const built = app({
        routes: [
          route.get("/id").handle(
            () =>
              Effect.gen(function* () {
                const repo = yield* Repo
                return ok({ label: repo.label })
              }) as unknown as object,
          ),
        ],
        plugins: [effectPlugin({ layer: makeTrackedLayer(released) })],
      })

      expect(await (await built.fetch(new Request("http://local/id"))).json()).toEqual({
        label: "instance-1",
      })

      {
        await using clone = testApp(built)
        expect(await (await clone.fetch(new Request("http://local/id"))).json()).toEqual({
          label: "instance-2",
        })
      }

      expect(released).toEqual([2])
      expect(await (await built.fetch(new Request("http://local/id"))).json()).toEqual({
        label: "instance-1",
      })
      await built.dispose()
      expect(released).toEqual([2, 1])
    }
  })

  test("effectSse sanitizes id/event/retry/data against SSE frame injection and handles undefined data", async () => {
    const api = hyperEffect().get("/sse", () =>
      effectSse(
        Stream.make(
          {
            id: "1\r\nevent: forged\0",
            event: "msg\ndata: pwned\r\0",
            retry: 1500.9,
            data: "line1\r\nline2\rline3\nline4",
          },
          { id: "2", retry: Number.NaN, data: undefined },
          { id: "3", retry: Number.POSITIVE_INFINITY, data: { ok: true } },
          { id: "4", retry: -25, data: "neg-retry" },
        ),
      ),
    )

    const res = await api.fetch(new Request("http://local/sse"))
    expect(res.status).toBe(200)
    const text = await res.text()

    expect(text).not.toContain("\0")
    expect(text).not.toContain("\r")
    expect(text).not.toContain("\nevent: forged\n")
    expect(text).not.toContain("\ndata: pwned\n")
    expect(text).toContain(
      "id: 1event: forged\nevent: msgdata: pwned\nretry: 1500\ndata: line1\ndata: line2\ndata: line3\ndata: line4\n\n",
    )
    expect(text).toContain("id: 2\ndata: \n\n")
    expect(text).toContain('id: 3\ndata: {"ok":true}\n\n')
    expect(text).toContain("id: 4\nretry: 0\ndata: neg-retry\n\n")
  })

  test("effectStream enforces pull-based backpressure and finalizes on reader.cancel()", async () => {
    let produced = 0
    let finalized = false

    const source = Stream.fromEffect(
      Effect.sync(() => {
        produced += 1
        return `chunk-${produced}\n`
      }),
    ).pipe(
      Stream.forever,
      Stream.ensuring(
        Effect.sync(() => {
          finalized = true
        }),
      ),
    )

    const api = hyperEffect().get("/bp", () => effectStream(source))
    const res = await api.fetch(new Request("http://local/bp"))
    expect(res.status).toBe(200)

    await Bun.sleep(20)
    // Pull-based backpressure: only initial highWaterMark (1) chunk pulled before consumer reads!
    expect(produced).toBeLessThanOrEqual(2)

    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(new TextDecoder().decode(first.value)).toBe("chunk-1\n")

    await Bun.sleep(20)
    expect(produced).toBeLessThanOrEqual(3)

    await reader.cancel()
    expect(finalized).toBe(true)
  })

  test("tracing spans emit url.path and url.scheme and NEVER leak query-string tokens", async () => {
    let capturedAttrs: Record<string, unknown> = {}

    const api = hyperEffect({ trace: true }).get("/secret/:id", function* () {
      const span = yield* Effect.currentSpan
      capturedAttrs = Object.fromEntries(span.attributes.entries())
      return ok({ ok: true })
    })

    const res = await api.fetch(
      new Request("https://example.com/secret/42?token=SUPER_SECRET_TOKEN&api_key=KEY_999"),
    )
    expect(res.status).toBe(200)
    expect(capturedAttrs["url.path"]).toBe("/secret/42")
    expect(capturedAttrs["url.scheme"]).toBe("https")
    expect(capturedAttrs["url.full"]).toBeUndefined()
    expect(JSON.stringify(capturedAttrs)).not.toContain("SUPER_SECRET_TOKEN")
    expect(JSON.stringify(capturedAttrs)).not.toContain("KEY_999")
  })

  test("504 TimeoutError never leaks internal error message onto the wire", async () => {
    const api = hyperEffect().get("/timeout-leak", () =>
      Effect.fail(new Cause.TimeoutError("SECRET_INTERNAL_SQL_TIMEOUT_HOST=10.0.0.9")),
    )

    const res = await api.fetch(new Request("http://local/timeout-leak"))
    expect(res.status).toBe(504)
    const body = (await res.json()) as { error: { code: string; message: string } }
    expect(body.error.code).toBe("request_timeout")
    expect(body.error.message).toBe("Operation timed out.")
    expect(JSON.stringify(body)).not.toContain("SECRET_INTERNAL_SQL_TIMEOUT_HOST")
  })

  test("effectRoute with .catchTag() still inherits app Layer and merges route error mappers on top of app mappers", async () => {
    const r = effectRoute
      .get("/items/:mode")
      .require<Repo>()
      .catchTag("RouteOnlyErr", (e: RouteOnlyErr) => ({
        status: 422,
        code: "route_err",
        message: `route:${e.info}`,
      }))
      .handle(function* ({ params }) {
        const repo = yield* Repo
        if (params.mode === "route-err") return yield* new RouteOnlyErr({ info: repo.label })
        if (params.mode === "parent-err") return yield* new ParentOnlyErr({ info: repo.label })
        return ok({ repo: repo.label })
      })

    const api = hyperEffect({ layer: Layer.succeed(Repo, { label: "app-repo" }) })
      .catchTag("ParentOnlyErr", (e: ParentOnlyErr) => ({
        status: 404,
        code: "parent_err",
        message: `parent:${e.info}`,
      }))
      .use(r)

    const rOk = await api.fetch(new Request("http://local/items/ok"))
    expect(rOk.status).toBe(200)
    expect(await rOk.json()).toEqual({ repo: "app-repo" })

    const rRouteErr = await api.fetch(new Request("http://local/items/route-err"))
    expect(rRouteErr.status).toBe(422)
    expect((await rRouteErr.json()).error.message).toBe("route:app-repo")

    const rParentErr = await api.fetch(new Request("http://local/items/parent-err"))
    expect(rParentErr.status).toBe(404)
    expect((await rParentErr.json()).error.message).toBe("parent:app-repo")
  })

  test("composeEffectMiddlewares is re-entrant under Effect.retry(next()) and catches sync throws inside Effect", async () => {
    let attempts = 0

    const retrier = effectMiddleware(function* ({ next }) {
      return yield* Effect.retry(next(), { times: 2 })
    })

    const innerMw = effectMiddleware(function* ({ next }) {
      attempts += 1
      if (attempts < 3) return yield* new FlakyErr({ attempt: attempts })
      return yield* next()
    })

    const syncThrowMw = effectMiddleware(() => {
      throw new Error("SYNC_MW_BOOM")
    })

    const api = hyperEffect()
      .get("/retry", { use: [retrier, innerMw] }, () => Effect.succeed(ok({ attempts })))
      .get("/sync-throw", { use: [syncThrowMw] }, () => Effect.succeed(ok({ ok: true })))
      .catchError((err) => {
        if (err instanceof Error && err.message === "SYNC_MW_BOOM") {
          return { status: 418, code: "caught_sync_throw", message: "handled" }
        }
        return undefined
      })

    const rRetry = await api.fetch(new Request("http://local/retry"))
    expect(rRetry.status).toBe(200)
    expect(await rRetry.json()).toEqual({ attempts: 3 })

    const rSyncThrow = await api.fetch(new Request("http://local/sync-throw"))
    expect(rSyncThrow.status).toBe(418)
  })

  test("fallback effectMiddleware wrapper checks active Effect env and memoizes url/cookies", async () => {
    let sameUrl = false
    let sameCookies = false
    let seenRepo = ""

    const fallbackMw = effectMiddleware<Repo>(function* ({ url, cookies, next }) {
      const repo = yield* Repo
      seenRepo = repo.label
      sameUrl = url === url
      sameCookies = cookies() === cookies()
      return yield* next()
    })

    // Mounted on a plain route inside an app({ plugins: [effectPlugin({ layer })] })
    const built = app({
      routes: [
        route
          .get("/fb")
          .use(fallbackMw)
          .handle(() => ok({ ok: true })),
      ],
      plugins: [effectPlugin({ layer: Layer.succeed(Repo, { label: "from-active-env" }) })],
    })

    const res = await built.fetch(new Request("http://local/fb", { headers: { cookie: "a=1" } }))
    expect(res.status).toBe(200)
    expect(seenRepo).toBe("from-active-env")
    expect(sameUrl).toBe(true)
    expect(sameCookies).toBe(true)
  })

  test("pre-aborted Request short-circuits with 499 BEFORE running Effect handler", async () => {
    let executed = false
    const api = hyperEffect().get("/abort-early", () =>
      Effect.sync(() => {
        executed = true
        return ok({ ok: true })
      }),
    )

    const ac = new AbortController()
    ac.abort()
    const res = await api.fetch(new Request("http://local/abort-early", { signal: ac.signal }))
    expect(res.status).toBe(499)
    expect(executed).toBe(false)
  })

  test("EffectRuntimeHolder supports Symbol.asyncDispose, HttpError has HTTP_ERROR_BRAND, and toStandardSchema throws TypeError on invalid input", async () => {
    let released = false
    const scopedLayer = Layer.effect(
      Repo,
      Effect.acquireRelease(Effect.succeed({ label: "disposable" }), () =>
        Effect.sync(() => {
          released = true
        }),
      ),
    )

    {
      await using holder = new EffectRuntimeHolder({ layer: scopedLayer })
      const ctx = await holder.getContext()
      expect(Context.get(ctx, Repo).label).toBe("disposable")
    }
    expect(released).toBe(true)

    const err = new HttpError({ status: 400, message: "bad" })
    expect(err[HTTP_ERROR_BRAND]).toBe(true)

    expect(() => toStandardSchema({} as never)).toThrow(TypeError)
  })

  test("Effect failures drop staged cookies() / responseHeaders and run plugin request.onError + formatError", async () => {
    const onErrorCalls: unknown[] = []
    let formatErrorCalled = false

    const api = hyperEffect({
      formatError: (err) => {
        formatErrorCalled = true
        return Response.json({ custom: err.code }, { status: err.status })
      },
    })
      .plugin({
        name: "error-observer",
        request: {
          onError({ error }) {
            onErrorCalls.push(error)
          },
        },
      })
      .get("/fail-with-cookie", ({ cookies, responseHeaders }) =>
        Effect.gen(function* () {
          cookies().set("leaked_sid", "secret", { httpOnly: true })
          responseHeaders.set("x-leaked", "yes")
          return yield* new HttpError({
            status: 403,
            code: "forbidden",
            message: "Access denied.",
          })
        }),
      )
      .get("/fail-raw-response", ({ cookies, responseHeaders }) =>
        Effect.gen(function* () {
          cookies().set("leaked_raw", "secret", { httpOnly: true })
          responseHeaders.set("x-leaked-raw", "yes")
          return yield* Effect.fail(new Response("denied", { status: 403 }))
        }),
      )

    const res = await api.fetch(new Request("http://local/fail-with-cookie"))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ custom: "forbidden" })
    expect(res.headers.getSetCookie()).toEqual([])
    expect(res.headers.get("x-leaked")).toBeNull()
    expect(formatErrorCalled).toBe(true)
    expect(onErrorCalls).toHaveLength(1)

    const rawRes = await api.fetch(new Request("http://local/fail-raw-response"))
    expect(rawRes.status).toBe(403)
    expect(rawRes.headers.getSetCookie()).toEqual([])
    expect(rawRes.headers.get("x-leaked-raw")).toBeNull()
  })
})
