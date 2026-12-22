import { describe, expect, test } from "bun:test"
import { Hyper, ok } from "@hyper/core"
import { type CircuitBreakerConfig, circuitBreaker, createCircuitBreaker } from "../index.ts"

function setup(config: CircuitBreakerConfig = {}) {
  const clock = { now: 1000 }
  const changes: string[] = []
  const breaker = createCircuitBreaker({
    failureThreshold: 2,
    resetTimeoutMs: 100,
    now: () => clock.now,
    onStateChange: (from, to) => changes.push(`${from}>${to}`),
    ...config,
  })
  const fail = () => {
    try {
      breaker.execute(() => {
        throw new Error("down")
      })
    } catch {
      // Expected: this is the failure being counted.
    }
  }
  return { breaker, clock, changes, fail }
}

describe("execute()", () => {
  test("a 5xx from fetch counts as a failure", async () => {
    const { breaker } = setup()
    for (let i = 0; i < 2; i++) {
      const res = await breaker.execute(async () => new Response("", { status: 502 }))
      expect(res.status).toBe(502)
    }
    expect(breaker.state).toBe("open")
    expect(() => breaker.execute(() => 1)).toThrow(/open/)
  })

  test("a 4xx doesn't, unless isFailure says so", async () => {
    const limited = async () => new Response("", { status: 429 })
    const a = setup().breaker
    const b = setup({ isFailure: (r) => r.status === 429 }).breaker
    for (let i = 0; i < 2; i++) await Promise.all([a.execute(limited), b.execute(limited)])
    expect([a.state, b.state]).toEqual(["closed", "open"])
  })

  test("returns values and rethrows errors unchanged", async () => {
    const { breaker } = setup()
    const boom = new Error("boom")
    expect(breaker.execute(() => 7)).toBe(7)
    expect(await breaker.execute(async () => 8)).toBe(8)
    await expect(Promise.resolve(breaker.execute(() => Promise.reject(boom)))).rejects.toBe(boom)
  })
})

describe("states", () => {
  test("a successful probe closes it, a failed one opens it again", () => {
    const { breaker, clock, changes, fail } = setup()
    fail()
    fail()
    clock.now += 100
    fail()
    expect(breaker.state).toBe("open")
    clock.now += 100
    breaker.execute(() => 1)
    expect(changes).toEqual([
      "closed>open",
      "open>half-open",
      "half-open>open",
      "open>half-open",
      "half-open>closed",
    ])
  })

  test("a probe that never finishes doesn't block it forever", () => {
    const { breaker, clock, fail } = setup()
    fail()
    fail()
    clock.now += 100
    void breaker.execute(() => new Promise(() => {}))
    expect(() => breaker.execute(() => 1)).toThrow(/open/)
    clock.now += 100
    expect(breaker.execute(() => 1)).toBe(1)
    expect(breaker.state).toBe("closed")
  })

  test("only one probe at a time, and successThreshold needs several", async () => {
    const { breaker, clock, fail } = setup({ successThreshold: 2 })
    fail()
    fail()
    clock.now += 100
    const slow = breaker.execute(() => Bun.sleep(1))
    expect(() => breaker.execute(() => 1)).toThrow()
    await slow
    expect(breaker.state).toBe("half-open")
    breaker.execute(() => 1)
    expect(breaker.state).toBe("closed")
  })

  test("old failures fall out of the window", () => {
    const { breaker, clock, fail } = setup({ windowMs: 50 })
    fail()
    clock.now += 51
    fail()
    expect(breaker.state).toBe("closed")
    fail()
    expect(breaker.state).toBe("open")
  })

  test("trip() and reset() override it", () => {
    const { breaker } = setup()
    breaker.trip()
    expect(breaker.state).toBe("open")
    breaker.reset()
    expect(breaker.execute(() => 1)).toBe(1)
    expect(() => createCircuitBreaker({ failureThreshold: 0 })).toThrow(/failureThreshold/)
  })
})

test("the middleware answers 503 with Retry-After without calling the handler", async () => {
  let calls = 0
  const app = new Hyper()
    .use(circuitBreaker({ failureThreshold: 1, resetTimeoutMs: 5000 }))
    .get("/", () => {
      calls++
      return new Response("", { status: 500 })
    })
    .get("/other", () => ok({}))
  await app.fetch(new Request("http://local/"))
  const res = await app.fetch(new Request("http://local/"))
  expect(res.status).toBe(503)
  expect(res.headers.get("retry-after")).toBe("5")
  expect(calls).toBe(1)
})
