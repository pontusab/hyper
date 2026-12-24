import { describe, expect, test } from "bun:test"
import { app } from "../runtime/app.ts"
import { route } from "../routing/route.ts"
import { settle, withTimeout } from "../security/timeout.ts"

const never = <T>(): Promise<T> => new Promise<T>(() => {})
const code = (e: unknown): string | undefined => (e as { code?: string }).code

describe("settle", () => {
  for (const ms of [0, 50, 30_000]) {
    test(`ms=${ms}: maps values and errors, also ones the continuation throws`, async () => {
      expect(
        await settle(
          Promise.resolve(1),
          ms,
          (v) => v + 1,
          () => -1,
        ),
      ).toBe(2)
      expect(
        await settle(
          Promise.reject(new Error("x")),
          ms,
          () => "ok",
          (e) => (e as Error).message,
        ),
      ).toBe("x")
      const boom = settle(
        Promise.resolve(1),
        ms,
        () => {
          throw new Error("boom")
        },
        (e) => (e as Error).message,
      )
      expect(await boom).toBe("boom")
    })
  }

  test("coarse wheel expires only overdue entries and drops their late result", async () => {
    let release!: (v: string) => void
    const late = new Promise<string>((r) => {
      release = r
    })
    let okCalls = 0
    const onOk = (v: string): string => {
      okCalls++
      return v
    }
    const expired = settle(late, 1000, onOk, (e) => code(e))
    const alive = settle(
      Bun.sleep(1900).then(() => "alive"),
      30_000,
      onOk,
      (e) => code(e),
    )
    const alsoExpired = settle(never<string>(), 1000, onOk, (e) => code(e))
    expect(await expired).toBe("request_timeout")
    expect(await alsoExpired).toBe("request_timeout")
    release("late")
    expect(await alive).toBe("alive")
    expect(okCalls).toBe(1)
  })

  test("withTimeout passes through values and errors", async () => {
    expect(await withTimeout(Promise.resolve("v"), 5000)).toBe("v")
    await expect(withTimeout(Promise.reject(new Error("no")), 5000)).rejects.toThrow("no")
  })
})

test("async handler over a coarse timeout returns 504 with secure headers", async () => {
  const a = app({
    routes: [
      route
        .get("/slow")
        .timeout(1000)
        .handle(() => never<string>()),
    ],
  })
  const res = await a.fetch(new Request("http://local/slow"))
  expect(res.status).toBe(504)
  expect(res.headers.get("x-content-type-options")).toBe("nosniff")
})
