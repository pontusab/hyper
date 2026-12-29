/**
 * Regression tests for `EffectHyper.use(HYPER_PLUGIN_EXTEND)` and guarded async
 * `fiber.addObserver` error handling (#75).
 */

import { describe, expect, test } from "bun:test"
import {
  type AppContext,
  HYPER_PLUGIN_EXTEND,
  type Hyper,
  type HyperContextExtension,
  type RouteMap,
} from "@hyper/core"
import { Effect } from "effect"
import { hyperEffect } from "../index.ts"

interface FakeLogger {
  set(data: Record<string, unknown>): void
}

function fakeEvlog(recorded: Record<string, unknown>[]): HyperContextExtension<{
  readonly log: FakeLogger
}> {
  const apply = <C extends AppContext, R extends RouteMap = {}, P extends string = string>(
    app: Hyper<C, R, P>,
  ): Hyper<C & { readonly log: FakeLogger }, R, P> => {
    app.plugin({
      name: "fake-evlog",
      derive: () => ({
        log: {
          set(data: Record<string, unknown>) {
            recorded.push(data)
          },
        },
      }),
    })
    return app as unknown as Hyper<C & { readonly log: FakeLogger }, R, P>
  }
  return Object.assign(apply, { [HYPER_PLUGIN_EXTEND]: true as const })
}

describe("#75 — EffectHyper.use(HYPER_PLUGIN_EXTEND) and async observer safety", () => {
  test("recognizes HYPER_PLUGIN_EXTEND extensions at runtime and widens ctx types", async () => {
    const logged: Record<string, unknown>[] = []
    const app = hyperEffect()
      .use(fakeEvlog(logged))
      .get("/ping", ({ ctx }) =>
        Effect.sync(() => {
          ctx.log.set({ ok: true, route: "/ping" })
          return { ok: true }
        }),
      )
      .build()

    const res = await app.fetch(new Request("http://localhost/ping"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(logged).toEqual([{ ok: true, route: "/ping" }])
  })

  test("rejects cleanly instead of hanging when onError throws inside an async fiber", async () => {
    const app = hyperEffect({
      onError: () => {
        throw new Error("mapper exploded")
      },
    })
      .get("/boom", () =>
        Effect.gen(function* () {
          yield* Effect.sleep("1 millis")
          return yield* Effect.fail("oops")
        }),
      )
      .build()

    const res = await app.fetch(new Request("http://localhost/boom"))
    expect(res.status).toBe(500)
  })
})
