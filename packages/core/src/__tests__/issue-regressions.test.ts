/**
 * Regression tests for core lifecycle, headers, streaming body limits,
 * pre-boot plugin disposal, and `request.before` short-circuiting (#72, #73, #74, #78).
 */

import { describe, expect, test } from "bun:test"
import { HyperError, hyper, limitBody, ok, readBytesBody, text } from "../index.ts"

function stringFieldSchema<K extends string>(key: K) {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "test",
      validate(input: unknown) {
        if (
          typeof input === "object" &&
          input !== null &&
          typeof (input as Record<string, unknown>)[key] === "string"
        ) {
          return { value: input as Record<K, string> }
        }
        return { issues: [{ message: `${key} must be a string`, path: [key] }] }
      },
    },
  }
}

function numberFieldSchema<K extends string>(key: K) {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "test",
      validate(input: unknown) {
        if (
          typeof input === "object" &&
          input !== null &&
          typeof (input as Record<string, unknown>)[key] === "number"
        ) {
          return { value: input as Record<K, number> }
        }
        return { issues: [{ message: `${key} must be a number`, path: [key] }] }
      },
    },
  }
}

describe("#72 — route headers on error responses and precedence over staged responseHeaders", () => {
  test("preserves route headers on thrown HyperError, validation error, invalid JSON, and custom formatError", async () => {
    const BodySchema = stringFieldSchema("name")
    const app = hyper({ security: { headers: false } })
      .get("/secret-error", { meta: { headers: { "cache-control": "no-store" } } }, () => {
        throw new HyperError({ status: 403, code: "forbidden", message: "Forbidden" })
      })
      .get(
        "/secret-async-error",
        { meta: { headers: { "cache-control": "no-store" } } },
        async () => {
          throw new HyperError({ status: 403, code: "forbidden", message: "Forbidden" })
        },
      )
      .post(
        "/secret-validate",
        { body: BodySchema, meta: { headers: { "cache-control": "no-store" } } },
        ({ body }) => ok(body),
      )
      .build()

    const errRes = await app.fetch(new Request("http://localhost/secret-error"))
    expect(errRes.status).toBe(403)
    expect(errRes.headers.get("cache-control")).toBe("no-store")

    const asyncErrRes = await app.fetch(new Request("http://localhost/secret-async-error"))
    expect(asyncErrRes.status).toBe(403)
    expect(asyncErrRes.headers.get("cache-control")).toBe("no-store")

    const badSchemaRes = await app.fetch(
      new Request("http://localhost/secret-validate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: 123 }),
      }),
    )
    expect(badSchemaRes.status).toBe(400)
    expect(badSchemaRes.headers.get("cache-control")).toBe("no-store")

    const badJsonRes = await app.fetch(
      new Request("http://localhost/secret-validate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      }),
    )
    expect(badJsonRes.status).toBe(400)
    expect(badJsonRes.headers.get("cache-control")).toBe("no-store")

    const customFmtApp = hyper({
      security: { headers: false },
      formatError: (err) => Response.json({ custom: err.code }, { status: err.status }),
    })
      .get("/fmt", { meta: { headers: { "cache-control": "no-store" } } }, () => {
        throw new HyperError({ status: 401, code: "unauthorized", message: "No" })
      })
      .build()
    const fmtRes = await customFmtApp.fetch(new Request("http://localhost/fmt"))
    expect(fmtRes.status).toBe(401)
    expect(fmtRes.headers.get("cache-control")).toBe("no-store")
  })

  test("route headers win over staged ctx.responseHeaders while keeping non-conflicting staged headers", async () => {
    const app = hyper({ security: { headers: false } })
      .get(
        "/plain",
        { meta: { headers: { "cache-control": "no-store" } } },
        ({ responseHeaders }) => {
          responseHeaders.set("cache-control", "public, max-age=60")
          responseHeaders.set("x-custom", "kept")
          return { ok: true }
        },
      )
      .get(
        "/resp",
        { meta: { headers: { "cache-control": "no-store" } } },
        ({ responseHeaders }) => {
          responseHeaders.set("cache-control", "public, max-age=60")
          responseHeaders.set("x-custom", "kept")
          return text("ok")
        },
      )
      .build()

    const r1 = await app.fetch(new Request("http://localhost/plain"))
    expect(r1.status).toBe(200)
    expect(r1.headers.get("cache-control")).toBe("no-store")
    expect(r1.headers.get("x-custom")).toBe("kept")

    const r2 = await app.fetch(new Request("http://localhost/resp"))
    expect(r2.status).toBe(200)
    expect(r2.headers.get("cache-control")).toBe("no-store")
    expect(r2.headers.get("x-custom")).toBe("kept")
  })

  test("Bun.serve native routes preserve route headers on error responses", async () => {
    const BodySchema = stringFieldSchema("name")
    const built = hyper({ security: { headers: false } })
      .get("/err", { meta: { headers: { "cache-control": "no-store" } } }, () => {
        throw new HyperError({ status: 403, code: "forbidden", message: "Forbidden" })
      })
      .post(
        "/post",
        { body: BodySchema, meta: { headers: { "cache-control": "no-store" } } },
        ({ body }) => ok(body),
      )
      .build()

    const server = Bun.serve({ port: 0, routes: built.routes, fetch: built.fetch })
    const base = `http://127.0.0.1:${server.port}`
    try {
      const r1 = await fetch(`${base}/err`)
      expect(r1.status).toBe(403)
      expect(r1.headers.get("cache-control")).toBe("no-store")

      const r2 = await fetch(`${base}/post`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: 42 }),
      })
      expect(r2.status).toBe(400)
      expect(r2.headers.get("cache-control")).toBe("no-store")

      const r3 = await fetch(`${base}/post`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      })
      expect(r3.status).toBe(400)
      expect(r3.headers.get("cache-control")).toBe("no-store")
    } finally {
      server.stop(true)
    }
  })
})

describe("#73 — lazy limitBody does not pull rawBody streams before handler reads req.body", () => {
  test("does not pull chunks when handler rejects without reading req.body", async () => {
    let pulled = 0
    const app = hyper()
      .post("/upload", { rawBody: true, bodyLimitBytes: 1024 }, () => {
        return new Response("Unauthorized", { status: 401 })
      })
      .build()

    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled++
          controller.enqueue(new Uint8Array(64))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )

    const res = await app.fetch(
      new Request("http://localhost/upload", { method: "POST", body: stream }),
    )
    expect(res.status).toBe(401)
    expect(pulled).toBe(0)
  })

  test("enforces bodyLimitBytes lazily when handler consumes req.body and cancels upstream on 413", async () => {
    let cancelled = false
    const app = hyper()
      .post("/upload", { rawBody: true, bodyLimitBytes: 100 }, async ({ req }) => {
        const textBody = await req.text()
        return ok({ len: textBody.length })
      })
      .build()

    // Under limit succeeds
    const small = await app.fetch(
      new Request("http://localhost/upload", { method: "POST", body: "a".repeat(80) }),
    )
    expect(small.status).toBe(200)
    expect(await small.json()).toEqual({ len: 80 })

    // Over limit errors with 413 and cancels upstream
    let chunks = 0
    const bigStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          chunks++
          controller.enqueue(new Uint8Array(64).fill(65))
          if (chunks >= 5) controller.close()
        },
        cancel() {
          cancelled = true
        },
      },
      { highWaterMark: 0 },
    )
    const big = await app.fetch(
      new Request("http://localhost/upload", { method: "POST", body: bigStream }),
    )
    expect(big.status).toBe(413)
    expect(cancelled).toBe(true)
    expect(chunks).toBe(2) // stopped as soon as cumulative bytes (128) exceeded 100
  })
})

describe("#74 — dispose() runs plugin cleanup even before ready() or first request", () => {
  test("invokes plugin dispose() on cold shutdown when another plugin sets needsBoot", async () => {
    let disposed = 0
    const app = hyper()
      .plugin({
        name: "needs-boot",
        context: () => ({ ready: true }),
      })
      .plugin({
        name: "owns-resource",
        dispose() {
          disposed++
        },
      })
      .get("/health", () => ({ ok: true }))
      .build()

    await app.dispose()
    await app.dispose() // idempotent
    expect(disposed).toBe(1)
  })
})

describe("#78 — request.before receives matched params and can short-circuit before validation", () => {
  test("root request.before gets params, short-circuits sync/async before body & schema validation, and keeps security/route/onResponse headers", async () => {
    let seenParams: Readonly<Record<string, string>> | undefined
    let bodyPulled = 0
    let handlerCalled = false
    const onResponseHeaders: string[] = []

    const app = hyper({ security: { headers: true } })
      .plugin({
        name: "tenant-authz",
        request: {
          before({ params }) {
            seenParams = params
            if (params?.orgId === "denied") {
              return Response.json({ error: "forbidden" }, { status: 403 })
            }
          },
          onResponse({ res }) {
            onResponseHeaders.push(String(res.status))
            res.headers.set("x-on-response", "ran")
          },
        },
      })
      .plugin({
        name: "async-authz",
        request: {
          async before({ params }) {
            if (params?.orgId === "async-denied") {
              return Response.json({ error: "async_forbidden" }, { status: 403 })
            }
          },
        },
      })
      .post(
        "/orgs/:orgId/invoices",
        {
          body: numberFieldSchema("amount"),
          meta: { headers: { "cache-control": "no-store" } },
        },
        ({ params, body }) => {
          handlerCalled = true
          return ok({ orgId: params.orgId, amount: body.amount })
        },
      )
      .build()

    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          bodyPulled++
          controller.enqueue(new TextEncoder().encode("{invalid-json"))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )

    const denied = await app.fetch(
      new Request("http://localhost/orgs/denied/invoices", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stream,
      }),
    )
    expect(denied.status).toBe(403)
    expect(seenParams).toEqual({ orgId: "denied" })
    expect(bodyPulled).toBe(0)
    expect(handlerCalled).toBe(false)
    expect(denied.headers.get("cache-control")).toBe("no-store")
    expect(denied.headers.get("x-content-type-options")).toBe("nosniff")
    expect(denied.headers.get("x-on-response")).toBe("ran")

    const asyncDenied = await app.fetch(
      new Request("http://localhost/orgs/async-denied/invoices", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      }),
    )
    expect(asyncDenied.status).toBe(403)
    expect(asyncDenied.headers.get("cache-control")).toBe("no-store")
    expect(asyncDenied.headers.get("x-on-response")).toBe("ran")
    expect(handlerCalled).toBe(false)

    // Allowed org proceeds normally
    const allowed = await app.fetch(
      new Request("http://localhost/orgs/acme/invoices", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount: 42 }),
      }),
    )
    expect(allowed.status).toBe(200)
    expect(handlerCalled).toBe(true)
    expect(await allowed.json()).toEqual({ orgId: "acme", amount: 42 })
    expect(onResponseHeaders).toEqual(["403", "403", "200"])
  })

  test("mounted sub-app scoped request.before receives params and short-circuits cleanly", async () => {
    let subHandlerRan = false
    const sub = hyper()
      .plugin({
        name: "sub-guard",
        request: {
          before({ params }) {
            if (params?.id === "blocked") {
              return new Response("Blocked", { status: 403 })
            }
          },
        },
      })
      .get("/items/:id", ({ params }) => {
        subHandlerRan = true
        return ok({ id: params.id })
      })

    const root = hyper().use("/v1", sub).build()
    const blocked = await root.fetch(new Request("http://localhost/v1/items/blocked"))
    expect(blocked.status).toBe(403)
    expect(subHandlerRan).toBe(false)

    const allowed = await root.fetch(new Request("http://localhost/v1/items/ok"))
    expect(allowed.status).toBe(200)
    expect(subHandlerRan).toBe(true)
    expect(await allowed.json()).toEqual({ id: "ok" })
  })
})

describe("#83 — boot rollback / dispose invariants and non-blocking limitBody cancellation", () => {
  test("dispose() after a failed boot disposes bootless plugins exactly once regardless of order", async () => {
    let beforeDisposed = 0
    let afterDisposed = 0
    const app = hyper()
      .plugin({
        name: "owned-before",
        dispose() {
          beforeDisposed++
        },
      })
      .decorate(() => {
        throw new Error("boot failed")
      })
      .plugin({
        name: "owned-after",
        dispose() {
          afterDisposed++
        },
      })
      .build()

    try {
      await app.ready()
    } catch {
      // expected
    } finally {
      await app.dispose()
      await app.dispose() // idempotent
    }

    expect(beforeDisposed).toBe(1)
    expect(afterDisposed).toBe(1)
  })

  test("bootless plugins stay alive across transient failed-boot retries and dispose once at shutdown", async () => {
    let poolClosed = 0
    let attempts = 0
    const app = hyper()
      .plugin({
        name: "external-pool",
        dispose() {
          poolClosed++
        },
      })
      .decorate(() => {
        attempts++
        if (attempts === 1) throw new Error("transient outage")
        return { ready: true }
      })
      .get("/ping", () => ({ ok: true }))
      .build()

    await expect(app.ready()).rejects.toThrow("transient outage")
    expect(poolClosed).toBe(0)

    await app.ready()
    expect(poolClosed).toBe(0)
    const res = await app.fetch(new Request("http://localhost/ping"))
    expect(res.status).toBe(200)

    await app.dispose()
    expect(poolClosed).toBe(1)
  })

  test("multiple async decorate() plugins preceding a boot failure roll back exactly once", async () => {
    let dbDisposed = 0
    let cacheDisposed = 0
    let pluginDisposed = 0
    const app = hyper()
      .plugin({
        name: "booted-async-1",
        async context() {
          await Bun.sleep(1)
          return { db: { [Symbol.asyncDispose]: () => void dbDisposed++ } }
        },
        dispose() {
          pluginDisposed++
        },
      })
      .decorate(async () => {
        await Bun.sleep(1)
        return { cache: { [Symbol.dispose]: () => void cacheDisposed++ } }
      })
      .decorate(async () => {
        await Bun.sleep(1)
        throw new Error("third plugin failed")
      })
      .build()

    await expect(app.ready()).rejects.toThrow("third plugin failed")
    await app.dispose()

    expect(dbDisposed).toBe(1)
    expect(cacheDisposed).toBe(1)
    expect(pluginDisposed).toBe(1)
  })

  test("loadEnv() failure still disposes bootless plugins on app.dispose(), and post-dispose ready() refuses to start a new boot", async () => {
    let envRuns = 0
    let disposed = 0
    const app = hyper()
      .plugin({
        name: "failing-env",
        loadEnv() {
          envRuns++
          throw new Error("missing env")
        },
      })
      .plugin({
        name: "owned",
        dispose() {
          disposed++
        },
      })
      .build()

    await expect(app.ready()).rejects.toThrow("missing env")
    await app.dispose()
    expect(disposed).toBe(1)
    expect(envRuns).toBe(1)

    // Subsequent ready() after dispose() fails without re-running loadEnv/boot.
    await expect(app.ready()).rejects.toThrow("disposed")
    expect(envRuns).toBe(1)
  })

  test("limitBody() rejects immediately with 413 even when upstream cancel() hangs or throws", async () => {
    let cancelReason: unknown
    const hangingSource = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2))
      },
      cancel(reason) {
        cancelReason = reason
        return new Promise<void>(() => {})
      },
    })

    const limited = limitBody(hangingSource, 1)
    let caught: unknown
    try {
      await Promise.race([
        limited.getReader().read(),
        Bun.sleep(500).then(() => {
          throw new Error("timed out waiting for 413")
        }),
      ])
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(HyperError)
    expect((caught as HyperError).status).toBe(413)
    expect((caught as HyperError).code).toBe("body_too_large")
    expect(cancelReason).toBe(caught)

    // Synchronous throw in upstream cancel() also propagates 413 cleanly.
    const throwingSource = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4))
      },
      cancel() {
        throw new Error("upstream cancel boom")
      },
    })
    await expect(limitBody(throwingSource, 2).getReader().read()).rejects.toMatchObject({
      status: 413,
      code: "body_too_large",
    })

    // Downstream cancel() on a hanging upstream cancel() does not stall either.
    const lazyHanging = new ReadableStream<Uint8Array>({
      cancel: () => new Promise<void>(() => {}),
    })
    await Promise.race([
      limitBody(lazyHanging, 10).cancel("stop"),
      Bun.sleep(500).then(() => {
        throw new Error("timed out waiting for cancel()")
      }),
    ])
  })

  test("readBytesBody() rejects immediately with 413 when upstream cancel() never settles", async () => {
    let cancelled = false
    const hangingBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(8))
      },
      cancel() {
        cancelled = true
        return new Promise<void>(() => {})
      },
    })
    const req = new Request("http://localhost/upload", { method: "POST", body: hangingBody })
    let caught: unknown
    try {
      await Promise.race([
        readBytesBody(req, { maxBytes: 4 }),
        Bun.sleep(500).then(() => {
          throw new Error("timed out waiting for 413")
        }),
      ])
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(HyperError)
    expect((caught as HyperError).status).toBe(413)
    expect(cancelled).toBe(true)
  })

  test("Hyper.listen() rejects double-listen and close() clears the disposed HyperApp so restart boots fresh", async () => {
    let boots = 0
    let disposes = 0
    const api = hyper()
      .decorate(() => {
        const id = ++boots
        return {
          resource: { bootId: id, [Symbol.dispose]: () => void disposes++ },
        }
      })
      .get("/id", ({ ctx }) => ({ bootId: ctx.resource.bootId }))

    api.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      expect(() =>
        api.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false }),
      ).toThrow("already listening")
      const first = await fetch(`http://127.0.0.1:${api.server!.port}/id`)
      expect(await first.json()).toEqual({ bootId: 1 })
    } finally {
      await api.close(false)
    }
    expect(disposes).toBe(1)

    // Re-listening after close() boots a fresh HyperApp instead of reusing the disposed one.
    api.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const second = await fetch(`http://127.0.0.1:${api.server!.port}/id`)
      expect(await second.json()).toEqual({ bootId: 2 })
    } finally {
      await api.close(false)
    }
    expect(disposes).toBe(2)
  })

  test("BootedState.wrapRequest maintains strict app.fetch() and Bun.serve .listen() parity", async () => {
    let wraps = 0
    const make = () =>
      hyper()
        .plugin({
          name: "req-wrapper",
          loadEnv() {
            return {
              env: {},
              async wrapRequest(_req, next) {
                wraps++
                const res = await next()
                const out = new Response(res.body, res)
                out.headers.set("x-wrapped", "yes")
                return out
              },
            }
          },
        })
        .get("/hello", () => "ok")

    const fetchRes = await make().fetch(new Request("http://localhost/hello"))
    expect(fetchRes.status).toBe(200)
    expect(fetchRes.headers.get("x-wrapped")).toBe("yes")

    const live = make().listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const liveRes = await fetch(`http://127.0.0.1:${live.server!.port}/hello`)
      expect(liveRes.status).toBe(200)
      expect(liveRes.headers.get("x-wrapped")).toBe("yes")
    } finally {
      await live.close(false)
    }
    expect(wraps).toBe(2)
  })

  test("failing derive() preserves earlier derived ctx fields for request.onError hooks", async () => {
    const seenTraceIds: unknown[] = []
    const app = hyper()
      .derive(() => ({ traceId: "trace-123" }))
      .derive(async () => {
        await Bun.sleep(1)
        throw new HyperError({ status: 401, message: "bad token" })
      })
      .plugin({
        name: "err-logger",
        reportsErrors: true,
        request: {
          onError({ ctx }) {
            seenTraceIds.push((ctx as Record<string, unknown>).traceId)
          },
        },
      })
      .get("/me", () => "ok")
      .build()

    const res = await app.fetch(new Request("http://localhost/me"))
    expect(res.status).toBe(401)
    expect(seenTraceIds).toEqual(["trace-123"])
  })

  test("serveNode() handles an already-aborted AbortSignal without throwing TDZ ReferenceError", async () => {
    const { serveNode } = await import("../adapters/node.ts")
    let disposed = 0
    const api = hyper()
      .plugin({
        name: "owned",
        dispose() {
          disposed++
        },
      })
      .get("/ping", () => "pong")

    const ac = new AbortController()
    ac.abort()
    const srv = await serveNode(api, {
      port: 0,
      hostname: "127.0.0.1",
      shutdownSignals: false,
      signal: ac.signal,
    })
    await srv.close(false)
    expect(disposed).toBe(1)
  })
})
