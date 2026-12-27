/** Every failure should reach `onError` and the client as a response, however it happens. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { EnvParseError, Hyper, type HyperPlugin, defineEnv, problemJson } from "../index.ts"
import type { StandardSchemaV1 } from "../schema/standard.ts"

const get = async (app: Hyper, path = "/") => await app.fetch(new Request(`http://x${path}`))

function recorder(): { plugin: HyperPlugin; seen: string[] } {
  const seen: string[] = []
  const plugin: HyperPlugin = {
    name: "recorder",
    reportsErrors: true,
    request: { onError: ({ error }) => void seen.push((error as Error).message) },
  }
  return { plugin, seen }
}

let errors: ReturnType<typeof spyOn>
beforeEach(() => {
  errors = spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => errors.mockRestore())

describe("errors", () => {
  for (const requestTimeoutMs of [0, 100, 5_000]) {
    test(`a value JSON can't hold is a 500 (timeout ${requestTimeoutMs})`, async () => {
      const { plugin, seen } = recorder()
      const app = new Hyper({ security: { requestTimeoutMs } })
        .use(plugin)
        .get("/", async () => ({ big: 1n }))
      const res = await get(app)
      expect(res.status).toBe(500)
      expect(await res.text()).not.toContain("BigInt")
      expect(seen).toHaveLength(1)
    })
  }

  for (const [kind, derive] of [
    ["sync", (): object => fail("derive")],
    ["async", async (): Promise<object> => fail("derive")],
  ] as const) {
    test(`a ${kind} derive() that throws reaches onError`, async () => {
      const { plugin, seen } = recorder()
      const app = new Hyper()
        .use(plugin)
        .derive(derive)
        .get("/", () => "ok")
      expect((await get(app)).status).toBe(500)
      expect(seen).toEqual(["derive"])
    })
  }

  test("an onError hook that throws hides neither the error nor the next hook", async () => {
    const { plugin, seen } = recorder()
    const app = new Hyper()
      .use({ name: "broken", request: { onError: () => fail("hook") } })
      .use(plugin)
      .get("/", () => fail("handler"))
    expect((await get(app)).status).toBe(500)
    expect(seen).toEqual(["handler"])
    expect(errors.mock.calls.flat().map(String).join()).toContain("hook")
  })
})

describe("starting", () => {
  test("a failed start is tried again, and closes what it had opened", async () => {
    const events: string[] = []
    let up = false
    const app = new Hyper()
      .decorate(() => {
        events.push("open")
        return { file: { [Symbol.dispose]: () => void events.push("close") } }
      })
      .decorate(() => (up ? { db: 1 } : fail("db down")))
      .get("/", () => "ok")
    const first = await get(app)
    expect(first.status).toBe(503)
    expect(first.headers.get("retry-after")).toBe("1")
    expect(events).toEqual(["open", "close"])
    up = true
    expect((await get(app)).status).toBe(200)
    expect(events).toEqual(["open", "close", "open"])
    await app.close()
    expect(events.at(-1)).toBe("close")
  })

  test("a plugin that fails to start closes the decorators too", async () => {
    let closed = 0
    const app = new Hyper()
      .decorate(() => ({ db: { [Symbol.asyncDispose]: async () => void closed++ } }))
      .use({ name: "broken", build: () => fail("build") })
      .get("/", () => "ok")
    const res = await get(app)
    expect(res.status).toBe(503)
    expect(res.headers.get("retry-after")).toBe("1")
    expect(closed).toBe(1)
  })

  test("ready() rejects with the original error and resolves once healthy", async () => {
    let secret = "short"
    const schema: StandardSchemaV1<unknown, { STRIPE_KEY: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate() {
          if (secret.length < 20) {
            return { issues: [{ message: "too short", path: ["STRIPE_KEY"] }] }
          }
          return { value: { STRIPE_KEY: secret } }
        },
      },
    }
    const app = new Hyper().use(defineEnv({ schema })).get("/health", () => "ok")

    await expect(app.ready()).rejects.toBeInstanceOf(EnvParseError)
    secret = "sk_live_0123456789abcdef"
    await expect(app.ready()).resolves.toBeUndefined()
    expect((await get(app, "/health")).status).toBe(200)
  })

  test("boot failure returns 503 with Retry-After, security headers, and formatError under fetch() and .listen() including static routes", async () => {
    const app = new Hyper({ security: { headers: true }, formatError: problemJson() })
      .decorate(() => fail("db offline"))
      .get("/health", "ok")
      .get("/api", () => ({ ok: true }))

    const fStatic = await get(app, "/health")
    expect(fStatic.status).toBe(503)
    expect(fStatic.headers.get("retry-after")).toBe("1")
    expect(fStatic.headers.get("x-content-type-options")).toBe("nosniff")
    expect(fStatic.headers.get("content-type")).toContain("application/problem+json")
    expect(await fStatic.text()).not.toContain("db offline")

    const live = app.listen({
      port: 0,
      hostname: "127.0.0.1",
      banner: false,
      drain: false,
      startup: "retry",
    })
    try {
      const base = `http://127.0.0.1:${live.server!.port}`
      const lStatic = await fetch(`${base}/health`)
      expect(lStatic.status).toBe(503)
      expect(Number(lStatic.headers.get("retry-after"))).toBeGreaterThanOrEqual(1)
      expect(lStatic.headers.get("x-content-type-options")).toBe("nosniff")
      expect(await lStatic.text()).not.toContain("db offline")

      const lApi = await fetch(`${base}/api`)
      expect(lApi.status).toBe(503)
      expect(Number(lApi.headers.get("retry-after"))).toBeGreaterThanOrEqual(1)
    } finally {
      await live.stop(false)
    }
  })

  test("startup: 'retry' boots on .listen(), throttles during backoff, and recovers in the background without traffic", async () => {
    let attempts = 0
    let up = false
    const app = new Hyper({ startup: "retry" })
      .decorate(() => {
        attempts++
        if (!up) fail("db starting")
        return { db: "ready" }
      })
      .get("/health", ({ ctx }) => ({ db: ctx.db }))

    const live = app.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      // Initial boot runs immediately on .listen() without waiting for a request.
      await Bun.sleep(20)
      expect(attempts).toBe(1)

      // Requests during backoff get 503 + Retry-After without hammering the failing decorator.
      const base = `http://127.0.0.1:${live.server!.port}`
      const r1 = await fetch(`${base}/health`)
      const r2 = await fetch(`${base}/health`)
      expect(r1.status).toBe(503)
      expect(r2.status).toBe(503)
      expect(Number(r1.headers.get("retry-after"))).toBeGreaterThanOrEqual(1)
      expect(attempts).toBe(1)

      // Bring dependency up and wait for background retry (~1s) with zero requests sent.
      up = true
      await Bun.sleep(1_150)
      expect(attempts).toBe(2)

      const okRes = await fetch(`${base}/health`)
      expect(okRes.status).toBe(200)
      expect(await okRes.json()).toEqual({ db: "ready" })
    } finally {
      await live.stop(false)
    }
  })

  test("default startup ('strict') throws synchronously before opening the port on bad env", async () => {
    const schema: StandardSchemaV1<unknown, { STRIPE_KEY: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: () => ({ issues: [{ message: "missing STRIPE_KEY", path: ["STRIPE_KEY"] }] }),
      },
    }
    const app = new Hyper().use(defineEnv({ schema, source: {} })).get("/health", () => "ok")

    expect(() => app.listen({ port: 0, banner: false, drain: false })).toThrow(EnvParseError)
    expect(app.server).toBeUndefined()
    expect("stop" in app).toBe(false)
  })

  test("default startup ('strict') exits with code 1 before opening the port on async boot failure", async () => {
    const child = Bun.spawn(
      [
        "bun",
        "-e",
        `import { Hyper } from ${JSON.stringify(import.meta.resolve("../index.ts"))}
         const app = new Hyper()
           .decorate(async () => { await Bun.sleep(10); throw new Error("db unreachable") })
           .get("/health", () => "ok")
           .listen({ port: 0, banner: true, drain: false })
         console.log("server_sync=" + Boolean(app.server))`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    const [stdout, stderr, code] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ])
    expect(code).toBe(1)
    expect(stdout).not.toContain("listening on")
    expect(stdout).toContain("server_sync=false")
    expect(stderr).toContain("hyper: startup failed")
    expect(stderr).toContain("db unreachable")
  })

  test("default startup ('strict') opens the port once async boot succeeds", async () => {
    const child = Bun.spawn(
      [
        "bun",
        "-e",
        `import { Hyper } from ${JSON.stringify(import.meta.resolve("../index.ts"))}
         const app = new Hyper()
           .decorate(async () => { await Bun.sleep(20); return { ready: true } })
           .get("/health", ({ ctx }) => ({ ready: ctx.ready }))
           .listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
         while (!app.server) await Bun.sleep(5)
         const res = await fetch("http://127.0.0.1:" + app.server.port + "/health")
         console.log("status=" + res.status + " body=" + await res.text())
         await app.close(false)`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    const [stdout, stderr, code] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ])
    expect(code).toBe(0)
    expect(stderr).toBe("")
    expect(stdout).toContain('status=200 body={"ready":true}')
  })

  test("async context + failing build rolls back opened resources exactly once", async () => {
    let disposed = 0
    const app = new Hyper()
      .use({
        name: "async-ctx-bad-build",
        context: async () => {
          await Bun.sleep(5)
          return {
            res: {
              [Symbol.asyncDispose]: async () => {
                await Bun.sleep(5)
                disposed++
              },
            },
          }
        },
        build: async () => {
          await Bun.sleep(5)
          fail("async build boom")
        },
      })
      .get("/", () => "ok")

    await expect(app.ready()).rejects.toThrow("async build boom")
    expect(disposed).toBe(1)
  })

  test("close() during async strict boot prevents the port from opening and disposes cleanly", async () => {
    let disposed = 0
    const app = new Hyper()
      .decorate(async () => {
        await Bun.sleep(30)
        return { db: { [Symbol.dispose]: () => void disposed++ } }
      })
      .get("/", () => "ok")
      .listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })

    expect(app.server).toBeUndefined()
    await app.close(false)
    await Bun.sleep(50)
    expect(app.server).toBeUndefined()
    expect(disposed).toBe(1)
  })

  test("dispose() after a failed boot does not double-dispose rolled-back plugins or dispose unbooted ones", async () => {
    const events: string[] = []
    const app = new Hyper()
      .use({
        name: "first",
        build: () => void events.push("first:build"),
        dispose: () => void events.push("first:dispose"),
      })
      .use({
        name: "failing",
        build: () => fail("boom"),
        dispose: () => void events.push("failing:dispose"),
      })
      .use({
        name: "never-reached",
        build: () => void events.push("never:build"),
        dispose: () => void events.push("never:dispose"),
      })
      .get("/", () => "ok")

    const built = app.build()
    await expect(built.ready()).rejects.toThrow("boom")
    await built.dispose()
    expect(events).toEqual(["first:build", "first:dispose"])
  })

  test("requests that arrive during one start share it", async () => {
    let starts = 0
    const app = new Hyper()
      .decorate(async () => {
        starts++
        await Bun.sleep(5)
        return { a: 1 }
      })
      .get("/", () => "ok")
    await Promise.all(Array.from({ length: 5 }, () => get(app)))
    expect(starts).toBe(1)
  })

  test("closing during a start still disposes", async () => {
    let closed = 0
    const app = new Hyper()
      .decorate(async () => {
        await Bun.sleep(10)
        return { db: { [Symbol.dispose]: () => void closed++ } }
      })
      .get("/", () => "ok")
      .build()
    const pending = app.fetch(new Request("http://x/"))
    await app.dispose?.()
    await pending
    expect(closed).toBe(1)
  })
})

describe("signals", () => {
  const children: Bun.Subprocess[] = []
  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL")
  })

  const run = async (signal: NodeJS.Signals, handler: string, options = "{ port: 0 }") => {
    const child = Bun.spawn(
      [
        "bun",
        "-e",
        `import { Hyper, sse } from ${JSON.stringify(import.meta.resolve("../index.ts"))}
         const app = new Hyper()
           .decorate(() => ({ db: { [Symbol.asyncDispose]: async () => { await Bun.sleep(5); console.log("closed db") } } }))
           .use({ name: "p", dispose: () => console.log("closed plugin") })
           .get("/", ${handler})
           .listen(${options})
         console.log("port=" + app.server.port + ";")`,
      ],
      { stdout: "pipe", stderr: "inherit" },
    )
    children.push(child)
    const reader = child.stdout.getReader()
    let started = ""
    while (!/port=\d+;/.test(started)) {
      const { value, done } = await reader.read()
      if (done) throw new Error(`the server didn't start: ${started}`)
      started += new TextDecoder().decode(value)
    }
    const port = /port=(\d+);/.exec(started)![1]
    const response = fetch(`http://localhost:${port}/`)
      .then((r) => r.text())
      .catch(() => "cut off")
    await Bun.sleep(100)
    child.kill(signal)
    let output = ""
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      output += new TextDecoder().decode(value)
    }
    return { output, code: await child.exited, body: await response }
  }

  test("SIGTERM finishes open requests, then disposes", async () => {
    const slow = `async () => { await Bun.sleep(300); return "done" }`
    const { output, code, body } = await run("SIGTERM", slow)
    expect(body).toBe("done")
    expect(output).toContain("closed db")
    expect(output).toContain("closed plugin")
    expect(code).toBe(143)
  })

  test("SIGINT does the same", async () => {
    const { output, code } = await run("SIGINT", `() => "ok"`)
    expect(output).toContain("closed db")
    expect(code).toBe(130)
  })

  test("an endless stream doesn't keep SIGTERM from cleaning up", async () => {
    const endless = `() => sse((async function* () { for (;;) { yield { data: "x" }; await Bun.sleep(10) } })())`
    const start = performance.now()
    const { output, code } = await run("SIGTERM", endless, "{ port: 0, drainTimeoutMs: 200 }")
    expect(output).toContain("closed db")
    expect(code).toBe(143)
    expect(performance.now() - start).toBeLessThan(4_000)
  })

  test("close() with a limit doesn't wait for an endless stream", async () => {
    let closed = 0
    const app = new Hyper()
      .use({ name: "p", dispose: () => void closed++ })
      .get("/", () => new Response(new ReadableStream({ start: (c) => c.enqueue("x") })))
      .listen(0)
    const res = await fetch(`http://localhost:${app.server!.port}/`)
    const reader = res.body!.getReader()
    await reader.read()
    const start = performance.now()
    await app.close(true, 50)
    expect(performance.now() - start).toBeLessThan(2_000)
    expect(closed).toBe(1)
    await reader.cancel().catch(() => {})
  })
})

function fail(message: string): never {
  throw new Error(message)
}
