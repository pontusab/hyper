import { describe, expect, test } from "bun:test"
import { Hyper, HyperError, middlewareTag, ok } from "@hyper/core"
import { type CircuitState, circuitBreaker, createCircuitBreaker } from "../index.ts"

describe("@hyper/circuit-breaker", () => {
  test("trips open after threshold failures and recovers via half-open", async () => {
    let now = 1_000
    let shouldFail = true
    const transitions: string[] = []

    const breaker = createCircuitBreaker({
      failureThreshold: 2,
      resetTimeoutMs: 5_000,
      successThreshold: 1,
      now: () => now,
      onStateChange(from: CircuitState, to: CircuitState) {
        transitions.push(`${from}->${to}`)
      },
    })

    const app = new Hyper().use(breaker.middleware()).get("/work", () => {
      if (shouldFail) return new Response("boom", { status: 500 })
      return ok({ ok: true })
    })

    // 1st + 2nd failures trip open
    expect((await app.fetch(new Request("http://local/work"))).status).toBe(500)
    expect(breaker.state).toBe("closed")
    expect((await app.fetch(new Request("http://local/work"))).status).toBe(500)
    expect(breaker.state).toBe("open")

    // Fast-fails with 503 while open
    const rejected = await app.fetch(new Request("http://local/work"))
    expect(rejected.status).toBe(503)
    expect(rejected.headers.get("retry-after")).toBe("5")
    expect(breaker.stats().totalRejected).toBe(1)

    // Advance past resetTimeoutMs -> half-open -> succeeds -> closed
    now += 5_000
    shouldFail = false
    const recovered = await app.fetch(new Request("http://local/work"))
    expect(recovered.status).toBe(200)
    expect(breaker.state).toBe("closed")
    expect(transitions).toEqual(["closed->open", "open->half-open", "half-open->closed"])
  })

  test("supports custom fallback and execute() wrapper", async () => {
    const breaker = createCircuitBreaker({ failureThreshold: 1 })
    await expect(
      Promise.resolve().then(() =>
        breaker.execute(() => {
          throw new Error("db down")
        }),
      ),
    ).rejects.toThrow("db down")
    expect(breaker.state).toBe("open")

    const app = new Hyper()
      .use(
        circuitBreaker({
          failureThreshold: 1,
          fallback: () => new Response("cached-fallback", { status: 200 }),
        }),
      )
      .get("/f", () => new Response("err", { status: 502 }))

    expect((await app.fetch(new Request("http://local/f"))).status).toBe(502)
    const fb = await app.fetch(new Request("http://local/f"))
    expect(fb.status).toBe(200)
    expect(await fb.text()).toBe("cached-fallback")
  })
})

test("client errors don't trip the breaker", async () => {
  const breaker = createCircuitBreaker({ failureThreshold: 2 })
  const notFound = () => {
    throw new HyperError({ status: 404, message: "nope" })
  }
  for (let i = 0; i < 5; i++) expect(() => breaker.execute(notFound)).toThrow()
  await expect(breaker.execute(async () => notFound())).rejects.toThrow()
  expect(breaker.state).toBe("closed")
})

test("stale timed-out half-open probe cannot corrupt newer circuit state, and middleware is tagged", async () => {
  let now = 1_000
  const breaker = createCircuitBreaker({
    failureThreshold: 1,
    resetTimeoutMs: 1_000,
    halfOpenMaxProbes: 1,
    successThreshold: 1,
    now: () => now,
  })
  // Trip open
  expect(() =>
    breaker.execute(() => {
      throw new Error("boom")
    }),
  ).toThrow("boom")
  expect(breaker.state).toBe("open")

  // Enter half-open with a hung probe
  now += 1_000
  let rejectHung!: (e: Error) => void
  const hung = breaker.execute(
    () =>
      new Promise<string>((_resolve, reject) => {
        rejectHung = reject
      }),
  ) as Promise<string>
  expect(breaker.state).toBe("half-open")

  // Probe times out; a second probe succeeds and closes the circuit
  now += 1_000
  expect(await breaker.execute(() => "ok")).toBe("ok")
  expect(breaker.state).toBe("closed")

  // Now the stale hung probe finally fails — must NOT re-open the healthy closed circuit
  rejectHung(new Error("late failure"))
  await expect(hung).rejects.toThrow("late failure")
  expect(breaker.state).toBe("closed")

  expect(middlewareTag(breaker.middleware())).toBe("@hyper/circuit-breaker")
  expect(middlewareTag(circuitBreaker())).toBe("@hyper/circuit-breaker")
})
