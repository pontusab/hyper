import { describe, expect, test } from "bun:test"
import {
  Hyper,
  HyperError,
  type HyperPlugin,
  type StandardSchemaV1,
  app,
  hyper,
  invoke,
  ok,
  route,
  testApp,
} from "../index.ts"
import { MAX_DEFERRED_PER_REQUEST } from "../runtime/context.ts"

const stringBody: StandardSchemaV1<{ readonly name: string }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate(v) {
      if (v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string") {
        return { value: v as { name: string } }
      }
      return { issues: [{ message: "name required" }] }
    },
  },
}

describe("ctx.defer()", () => {
  test("runs non-blockingly after the response is returned (destructured and method-style)", async () => {
    let taskStarted = false
    let taskFinished = false

    const api = hyper()
      .get("/destructured", ({ defer }) => {
        defer(async () => {
          taskStarted = true
          await Bun.sleep(40)
          taskFinished = true
        })
        return { queued: true }
      })
      .get("/method", (c) => {
        c.defer(async () => {
          await Bun.sleep(15)
          taskFinished = true
        })
        return "ok"
      })
      .build()

    const t0 = performance.now()
    const res = await api.fetch(new Request("http://local/destructured"))
    const elapsed = performance.now() - t0

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ queued: true })
    // Response must NOT have waited for the 40ms deferred task
    expect(taskFinished).toBe(false)
    expect(elapsed).toBeLessThan(35)

    await api.dispose()
    expect(taskStarted).toBe(true)
    expect(taskFinished).toBe(true)

    // Method-style c.defer(...) on another fresh app
    taskFinished = false
    const api2 = hyper()
      .get("/method", (c) => {
        c.defer(async () => {
          await Bun.sleep(10)
          taskFinished = true
        })
        return "ok"
      })
      .build()
    const res2 = await api2.fetch(new Request("http://local/method"))
    expect(await res2.text()).toBe("ok")
    expect(taskFinished).toBe(false)
    await api2.dispose()
    expect(taskFinished).toBe(true)
  })

  test("executes multiple deferred tasks in strict FIFO order (including route.derive + handler)", async () => {
    const order: string[] = []

    const derivedRoute = route
      .get("/fifo")
      .derive(({ defer }) => {
        defer(async () => {
          await Bun.sleep(20)
          order.push("derive-1")
        })
        return { tag: "from-derive" }
      })
      .handle(({ ctx, defer }) => {
        defer(async () => {
          await Bun.sleep(10)
          order.push(`handler-2:${ctx.tag}`)
        })
        defer(() => {
          order.push("handler-3")
        })
        return { ok: true }
      })

    const api = app({ routes: [derivedRoute] })
    const res = await api.fetch(new Request("http://local/fifo"))
    expect(res.status).toBe(200)
    expect(order).toEqual([])

    await api.dispose()
    expect(order).toEqual(["derive-1", "handler-2:from-derive", "handler-3"])
  })

  test("isolates sync throws and async rejections without crashing or blocking later tasks", async () => {
    const ran: string[] = []
    const origError = console.error
    const logged: unknown[][] = []
    console.error = (...args: unknown[]) => {
      logged.push(args)
    }

    try {
      const api = hyper()
        .get("/errors", ({ defer }) => {
          defer(() => {
            ran.push("task-1-throws-sync")
            throw new Error("sync boom")
          })
          defer(async () => {
            ran.push("task-2-rejects-async")
            await Bun.sleep(5)
            throw new Error("async boom")
          })
          defer(() => {
            ran.push("task-3-succeeds")
          })
          return ok({ status: "sent" })
        })
        .build()

      const res = await api.fetch(new Request("http://local/errors"))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ status: "sent" })

      await api.dispose()
      expect(ran).toEqual(["task-1-throws-sync", "task-2-rejects-async", "task-3-succeeds"])
      expect(logged.length).toBe(2)
    } finally {
      console.error = origError
    }
  })

  test("runs deferred tasks on HyperError, plain Error, and timeout error responses without leaking responseHeaders", async () => {
    const events: string[] = []
    const origError = console.error
    console.error = () => {}

    try {
      const api = hyper({ security: { requestTimeoutMs: 40 } })
        .get("/not-found", ({ defer, responseHeaders }) => {
          responseHeaders.set("x-should-not-leak", "secret")
          defer(() => {
            events.push("404-ran")
          })
          throw new HyperError({ status: 404, code: "not_found", message: "missing item" })
        })
        .get("/crash", ({ defer }) => {
          defer(() => {
            events.push("500-ran")
          })
          throw new Error("internal db failure")
        })
        .get("/slow", async ({ defer }) => {
          defer(() => {
            events.push("504-ran")
          })
          await Bun.sleep(150)
          return { late: true }
        })
        .post("/post-crash", { body: stringBody }, ({ defer }) => {
          defer(() => {
            events.push("post-500-ran")
          })
          throw new Error("post boom")
        })
        .build()

      const r404 = await api.fetch(new Request("http://local/not-found"))
      expect(r404.status).toBe(404)
      expect(r404.headers.get("x-should-not-leak")).toBeNull()

      const r500 = await api.fetch(new Request("http://local/crash"))
      expect(r500.status).toBe(500)
      expect(await r500.text()).not.toContain("internal db failure")

      const r504 = await api.fetch(new Request("http://local/slow"))
      expect(r504.status).toBe(504)

      const rPost = await api.fetch(
        new Request("http://local/post-crash", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "Ada" }),
        }),
      )
      expect(rPost.status).toBe(500)

      await api.dispose()
      expect(events).toEqual(["404-ran", "500-ran", "504-ran", "post-500-ran"])
    } finally {
      console.error = origError
    }
  })

  test("preserves parity across app.fetch(), live Bun.serve (.listen), and invoke() on GET, :param, POST JSON, and Response returns", async () => {
    const log: string[] = []

    const makeApp = () =>
      hyper()
        .get("/text", ({ defer }) => {
          defer(() => {
            log.push("text")
          })
          return "hello"
        })
        .get("/users/:id", ({ params, defer, responseHeaders }) => {
          responseHeaders.set("x-user", params.id)
          defer(() => {
            log.push(`param:${params.id}`)
          })
          return { id: params.id }
        })
        .post("/items", { body: stringBody }, ({ body, defer }) => {
          defer(() => {
            log.push(`post:${body.name}`)
          })
          return { created: body.name }
        })
        .get("/raw", ({ defer }) => {
          defer(() => {
            log.push("raw")
          })
          return new Response("raw-body", { status: 202 })
        })

    // 1. app.fetch()
    const fetchApp = makeApp().build()
    expect(await (await fetchApp.fetch(new Request("http://local/text"))).text()).toBe("hello")
    const pRes = await fetchApp.fetch(new Request("http://local/users/7"))
    expect(pRes.headers.get("x-user")).toBe("7")
    expect(await pRes.json()).toEqual({ id: "7" })
    expect(
      await (
        await fetchApp.fetch(
          new Request("http://local/items", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "alpha" }),
          }),
        )
      ).json(),
    ).toEqual({ created: "alpha" })
    expect((await fetchApp.fetch(new Request("http://local/raw"))).status).toBe(202)
    await fetchApp.dispose()
    expect(log).toEqual(["text", "param:7", "post:alpha", "raw"])

    // 2. Live Bun.serve (.listen) — exercises native Bun.serve routes (`compileDirectHandler` & `compileJsonPost`)
    log.length = 0
    const live = makeApp().listen({ port: 0, hostname: "127.0.0.1", banner: false })
    const base = `http://127.0.0.1:${live.server!.port}`
    try {
      expect(await (await fetch(`${base}/text`)).text()).toBe("hello")
      const lp = await fetch(`${base}/users/9`)
      expect(lp.headers.get("x-user")).toBe("9")
      expect(await lp.json()).toEqual({ id: "9" })
      expect(
        await (
          await fetch(`${base}/items`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "beta" }),
          })
        ).json(),
      ).toEqual({ created: "beta" })
      expect((await fetch(`${base}/raw`)).status).toBe(202)
    } finally {
      await live.close(true)
    }
    expect(log).toEqual(["text", "param:9", "post:beta", "raw"])

    // 3. invoke()
    log.length = 0
    const invApp = makeApp().build()
    const inv = await invoke(invApp, { method: "POST", path: "/items", body: { name: "gamma" } })
    expect(inv.status).toBe(200)
    expect(inv.data).toEqual({ created: "gamma" })
    await invApp.dispose()
    expect(log).toEqual(["post:gamma"])
  })

  test("app.dispose() drains deferred tasks BEFORE plugin dispose() and static context disposal", async () => {
    const lifecycle: string[] = []
    let dbClosed = false

    const dbPlugin: HyperPlugin = {
      name: "test-db",
      context: () => ({
        db: {
          write: () => lifecycle.push(`db-write:closed=${dbClosed}`),
          [Symbol.asyncDispose]: () => {
            dbClosed = true
            lifecycle.push("context-dispose")
          },
        },
      }),
      request: {
        after: () => {
          lifecycle.push("after-hook")
        },
      },
      dispose: () => {
        lifecycle.push("plugin-dispose")
      },
    }

    const api = app({
      plugins: [dbPlugin],
      routes: [
        route.get("/audit").handle(({ ctx, defer }) => {
          const db = (ctx as unknown as { db: { write: () => void } }).db
          defer(async () => {
            await Bun.sleep(25)
            db.write()
            lifecycle.push("deferred-done")
          })
          return { ok: true }
        }),
      ],
    })

    const res = await api.fetch(new Request("http://local/audit"))
    expect(res.status).toBe(200)
    await api.dispose()

    expect(lifecycle).toEqual([
      "after-hook",
      "db-write:closed=false",
      "deferred-done",
      "plugin-dispose",
      "context-dispose",
    ])
  })

  test("Hyper.close(true, drainLimitMs) bounds slow deferred tasks and still disposes plugins; close(false) skips drain", async () => {
    let pluginDisposed = false
    let slowFinished = false
    const plugin: HyperPlugin = {
      name: "cleanup",
      dispose: () => {
        pluginDisposed = true
      },
    }

    const srv = new Hyper()
      .plugin(plugin)
      .get("/hang", ({ defer }) => {
        defer(async () => {
          await Bun.sleep(3_000)
          slowFinished = true
        })
        return { ok: true }
      })
      .listen({ port: 0, hostname: "127.0.0.1", banner: false })

    const base = `http://127.0.0.1:${srv.server!.port}`
    expect((await fetch(`${base}/hang`)).status).toBe(200)

    const t0 = performance.now()
    await srv.close(true, 80)
    const elapsed = performance.now() - t0

    expect(elapsed).toBeLessThan(500)
    expect(slowFinished).toBe(false)
    expect(pluginDisposed).toBe(true)

    // close(false) skips drain immediately
    let plugin2Disposed = false
    const srv2 = new Hyper()
      .plugin({
        name: "cleanup-2",
        dispose: () => {
          plugin2Disposed = true
        },
      })
      .get("/hang2", ({ defer }) => {
        defer(async () => {
          await Bun.sleep(3_000)
        })
        return { ok: true }
      })
      .listen({ port: 0, hostname: "127.0.0.1", banner: false })

    expect((await fetch(`http://127.0.0.1:${srv2.server!.port}/hang2`)).status).toBe(200)
    const t1 = performance.now()
    await srv2.close(false)
    expect(performance.now() - t1).toBeLessThan(150)
    expect(plugin2Disposed).toBe(true)
  })

  test("enforces MAX_DEFERRED_PER_REQUEST cap, rejects non-functions, and rejects late defer() calls after finalization", async () => {
    const origError = console.error
    console.error = () => {}

    try {
      let lateError: unknown
      let nestedError: unknown

      const api = hyper()
        .get("/cap", ({ defer }) => {
          for (let i = 0; i < MAX_DEFERRED_PER_REQUEST + 1; i++) {
            defer(() => {})
          }
          return { ok: true }
        })
        .get("/bad-arg", ({ defer }) => {
          defer("not-a-fn" as unknown as () => void)
          return { ok: true }
        })
        .get("/nested", ({ defer }) => {
          defer(() => {
            try {
              defer(() => {})
            } catch (e) {
              nestedError = e
            }
          })
          return { ok: true }
        })
        .get("/late", ({ defer }) => {
          setTimeout(() => {
            try {
              defer(() => {})
            } catch (e) {
              lateError = e
            }
          }, 10)
          return { ok: true }
        })
        .build()

      const capRes = await api.fetch(new Request("http://local/cap"))
      expect(capRes.status).toBe(500)
      // Masked client error — does not leak internal limit details
      expect(await capRes.text()).not.toContain("MAX_DEFERRED")

      const badRes = await api.fetch(new Request("http://local/bad-arg"))
      expect(badRes.status).toBe(500)

      expect((await api.fetch(new Request("http://local/nested"))).status).toBe(200)
      expect((await api.fetch(new Request("http://local/late"))).status).toBe(200)

      await api.dispose()
      expect(nestedError).toBeInstanceOf(Error)
      expect((nestedError as Error).message).toContain("after response finalized")

      await Bun.sleep(25)
      expect(lateError).toBeInstanceOf(Error)
      expect((lateError as Error).message).toContain("after response finalized")
    } finally {
      console.error = origError
    }
  })

  test("rejects late method-style c.defer() on fetch(), live Bun.serve, GET 504, and POST 504 without running stale tasks", async () => {
    const origError = console.error
    console.error = () => {}

    try {
      const results = {
        fetchThrew: false,
        fetchRan: false,
        liveThrew: false,
        liveRan: false,
        get504Threw: false,
        get504Ran: false,
        post504Threw: false,
        post504Ran: false,
      }

      const makeApi = () =>
        hyper({ security: { requestTimeoutMs: 30 } })
          .get("/late-fetch", (c) => {
            setTimeout(() => {
              try {
                c.defer(() => {
                  results.fetchRan = true
                })
              } catch {
                results.fetchThrew = true
              }
            }, 5)
            return { ok: true }
          })
          .get("/late-live", (c) => {
            setTimeout(() => {
              try {
                c.defer(() => {
                  results.liveRan = true
                })
              } catch {
                results.liveThrew = true
              }
            }, 5)
            return "ok"
          })
          .get("/get-timeout", async (c) => {
            await Bun.sleep(70)
            try {
              c.defer(() => {
                results.get504Ran = true
              })
            } catch {
              results.get504Threw = true
            }
            return { late: true }
          })
          .post("/post-timeout", { body: stringBody }, async (c) => {
            await Bun.sleep(70)
            try {
              c.defer(() => {
                results.post504Ran = true
              })
            } catch {
              results.post504Threw = true
            }
            return { late: true }
          })

      const fetchApi = makeApi().build()
      expect((await fetchApi.fetch(new Request("http://local/late-fetch"))).status).toBe(200)
      expect((await fetchApi.fetch(new Request("http://local/get-timeout"))).status).toBe(504)
      expect(
        (
          await fetchApi.fetch(
            new Request("http://local/post-timeout", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ name: "Ada" }),
            }),
          )
        ).status,
      ).toBe(504)

      const live = makeApi().listen({ port: 0, hostname: "127.0.0.1", banner: false })
      try {
        expect((await fetch(`http://127.0.0.1:${live.server!.port}/late-live`)).status).toBe(200)
        await Bun.sleep(90)
      } finally {
        await live.close(true)
      }
      await fetchApi.dispose()

      expect(results).toEqual({
        fetchThrew: true,
        fetchRan: false,
        liveThrew: true,
        liveRan: false,
        get504Threw: true,
        get504Ran: false,
        post504Threw: true,
        post504Ran: false,
      })
    } finally {
      console.error = origError
    }
  })

  test("route.derive() preserves defer() after next(mapped) middleware and middleware short-circuit", async () => {
    const order: string[] = []

    const mappedRoute = route
      .get("/mapped")
      .use(({ next }) => next({ custom: 1 }))
      .derive(({ defer }) => {
        defer(() => {
          order.push("derive-after-mapped")
        })
        return { tag: "ok" }
      })
      .handle(({ ctx, defer }) => {
        defer(() => {
          order.push(`handler:${ctx.tag}`)
        })
        return { ok: true }
      })

    const shortRoute = route
      .get("/short")
      .derive(({ defer }) => {
        defer(() => {
          order.push("derive-before-short")
        })
        return {}
      })
      .use(() => new Response("blocked", { status: 403 }))
      .handle(() => ({ never: true }))

    const api = app({ routes: [mappedRoute, shortRoute] })
    expect((await api.fetch(new Request("http://local/mapped"))).status).toBe(200)
    expect((await api.fetch(new Request("http://local/short"))).status).toBe(403)
    await api.dispose()

    expect(order).toEqual(["derive-after-mapped", "handler:ok", "derive-before-short"])
  })

  test("concurrent Hyper.close() waits for in-flight requests and deferred tasks before disposing plugins", async () => {
    const events: string[] = []
    let handlerStarted!: () => void
    const started = new Promise<void>((r) => {
      handlerStarted = r
    })

    const srv = new Hyper()
      .plugin({
        name: "ordered-plugin",
        dispose: () => {
          events.push("plugin-dispose")
        },
      })
      .get("/slow", async ({ defer }) => {
        events.push("handler-start")
        handlerStarted()
        await Bun.sleep(60)
        defer(async () => {
          await Bun.sleep(25)
          events.push("deferred-done")
        })
        events.push("handler-end")
        return { ok: true }
      })
      .listen({ port: 0, hostname: "127.0.0.1", banner: false })

    const reqPromise = fetch(`http://127.0.0.1:${srv.server!.port}/slow`)
    await started

    const c1 = srv.close(true, 1_000)
    const c2 = srv.close(true, 1_000)
    const [res] = await Promise.all([reqPromise, c1, c2])
    expect(res.status).toBe(200)

    expect(events).toEqual(["handler-start", "handler-end", "deferred-done", "plugin-dispose"])
  })

  test("isolates deferred tracking per app and across testApp() clones", async () => {
    let aDone = false
    let bDone = false

    const base = hyper()
      .get("/a", ({ defer }) => {
        defer(async () => {
          await Bun.sleep(10)
          aDone = true
        })
        return { which: "a" }
      })
      .get("/b", ({ defer }) => {
        defer(async () => {
          await Bun.sleep(250)
          bDone = true
        })
        return { which: "b" }
      })
      .build()

    const appA = testApp(base)
    const appB = testApp(base)

    expect((await appA.fetch(new Request("http://local/a"))).status).toBe(200)
    expect((await appB.fetch(new Request("http://local/b"))).status).toBe(200)

    const t0 = performance.now()
    await appA.dispose()
    // Disposing appA MUST NOT wait for appB's 250ms deferred task
    expect(performance.now() - t0).toBeLessThan(120)
    expect(aDone).toBe(true)
    expect(bDone).toBe(false)

    await appB.dispose()
    expect(bDone).toBe(true)
  })
})
