/** Every failure should reach `onError` and the client as a response, however it happens. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { Hyper, type HyperPlugin } from "../index.ts"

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
    expect((await get(app)).status).toBe(500)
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
    expect((await get(app)).status).toBe(500)
    expect(closed).toBe(1)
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
