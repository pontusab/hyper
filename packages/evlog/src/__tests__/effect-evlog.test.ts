/**
 * Regression tests for `@hyper/evlog` unwrapping `EvlogError` from `500 internal_error`
 * `HyperError.cause` (e.g. from `@hyper/effect` `causeToOutcome`) while respecting
 * explicit custom `HyperError` mappings (#75).
 */

import { describe, expect, test } from "bun:test"
import { HyperError, asHyperError, hyper } from "@hyper/core"
import { createError } from "evlog"
import { evlog } from "../index.ts"

describe("#75 — evlog unwraps EvlogError wrapped in 500 internal_error HyperError.cause", () => {
  test("unwraps EvlogError from asHyperError(evlogErr) and preserves status, why, and fix", async () => {
    const events: Record<string, unknown>[] = []
    const app = hyper()
      .use(
        evlog({
          enabled: true,
          drain: (ctx) => {
            events.push(ctx.event as Record<string, unknown>)
          },
        }),
      )
      .get("/wrapped", () => {
        throw asHyperError(
          createError({
            status: 402,
            message: "Payment failed",
            why: "Card declined",
            fix: "Try another card",
          }),
        )
      })
      .get("/explicit", () => {
        throw new HyperError({
          status: 418,
          code: "mapped",
          message: "Mapped explicitly",
          cause: createError({ status: 402, message: "Underlying" }),
        })
      })
      .build()

    const r1 = await app.fetch(new Request("http://localhost/wrapped"))
    expect(r1.status).toBe(402)
    const b1 = (await r1.json()) as { error: { message: string; why?: string; fix?: string } }
    expect(b1.error.message).toBe("Payment failed")
    expect(b1.error.why).toBe("Card declined")
    expect(b1.error.fix).toBe("Try another card")
    expect(events[0]?.status).toBe(402)

    const r2 = await app.fetch(new Request("http://localhost/explicit"))
    expect(r2.status).toBe(418)
    const b2 = (await r2.json()) as { error: { code: string; message: string } }
    expect(b2.error.code).toBe("mapped")
    expect(b2.error.message).toBe("Mapped explicitly")
  })
})
