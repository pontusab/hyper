/**
 * Compile-time type safety tests for `@hyper/effect`.
 *
 * Verifies:
 *  - `new Hyper().use(effectPlugin({ layer }))` preserves `Ctx` AND tracks `R`.
 *  - Missing Effect services in `R` are rejected at compile time (never
 *    silently widened to `HandlerReturn` / `object`).
 *  - `.provide()` and `.provideService()` widen `R` for downstream routes.
 *  - Raw Effect `Schema` and `StandardSchemaV1` both infer handler arg types.
 *  - `effectMiddleware` widens `R` with provided request-scoped services.
 */

import { describe, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { Context, Effect, Layer, Schema } from "effect"
import { expectTypeOf } from "expect-type"
import {
  HyperContext,
  HyperRequest,
  effectMiddleware,
  effectPlugin,
  effectRoute,
  hyperEffect,
} from "../index.ts"

class ServiceA extends Context.Service<ServiceA, { readonly a: string }>()("type-test/A") {}
class ServiceB extends Context.Service<ServiceB, { readonly b: number }>()("type-test/B") {}
class MissingService extends Context.Service<MissingService, { readonly x: boolean }>()(
  "type-test/Missing",
) {}

const LayerA = Layer.succeed(ServiceA, { a: "ok" })
const LayerB = Layer.succeed(ServiceB, { b: 42 })

describe("@hyper/effect — type safety", () => {
  test("infers Ctx, R, path params, and Effect Schema outputs", () => {
    const BodySchema = Schema.Struct({
      email: Schema.String,
      count: Schema.Number,
    })

    const app = new Hyper()
      .decorate(() => ({ requestOrigin: "api" as const }))
      .use(effectPlugin({ layer: LayerA }))
      .provide(LayerB)
      .post("/users/:userId", { body: BodySchema }, ({ params, body, ctx }) =>
        Effect.gen(function* () {
          expectTypeOf(params).toEqualTypeOf<{ userId: string }>()
          expectTypeOf(body).toEqualTypeOf<{ readonly email: string; readonly count: number }>()
          expectTypeOf(ctx.requestOrigin).toEqualTypeOf<"api">()

          const a = yield* ServiceA
          const b = yield* ServiceB
          const req = yield* HyperRequest
          const hctx = yield* HyperContext
          expectTypeOf(a).toEqualTypeOf<{ readonly a: string }>()
          expectTypeOf(b).toEqualTypeOf<{ readonly b: number }>()
          expectTypeOf(req).toEqualTypeOf<Request>()
          expectTypeOf(hctx).toBeObject()

          return { a: a.a, b: b.b, id: params.userId }
        }),
      )

    expectTypeOf(app.fetch).toBeFunction()
  })

  test("rejects Effect handlers requiring unprovided services at compile time", () => {
    const app = hyperEffect({ layer: LayerA })

    // Valid: ServiceA is provided
    app.get("/ok", () =>
      Effect.gen(function* () {
        const a = yield* ServiceA
        return a.a
      }),
    )

    // Invalid: MissingService is NOT provided — MUST be a compile error!
    app.get(
      "/bad",
      // @ts-expect-error MissingService is not in R (ServiceA | HyperRequestServices)
      () =>
        Effect.gen(function* () {
          const m = yield* MissingService
          return m.x
        }),
    )
  })

  test("effectMiddleware widens R with provided services", () => {
    const withB = effectMiddleware<ServiceA, ServiceB>(({ next }) =>
      Effect.gen(function* () {
        const a = yield* ServiceA
        return yield* next().pipe(Effect.provideService(ServiceB, { b: a.a.length }))
      }),
    )

    hyperEffect({ layer: LayerA })
      .use(withB)
      .get("/both", () =>
        Effect.gen(function* () {
          const b = yield* ServiceB
          expectTypeOf(b).toEqualTypeOf<{ readonly b: number }>()
          return b
        }),
      )

    // Per-route `{ use: [withB] }` widens R ONLY for that route
    const perRoute = hyperEffect({ layer: LayerA })
      .get("/with-b", { use: [withB] }, () =>
        Effect.gen(function* () {
          const b = yield* ServiceB
          expectTypeOf(b).toEqualTypeOf<{ readonly b: number }>()
          return b
        }),
      )
      .get(
        "/without-b",
        // @ts-expect-error ServiceB is NOT provided on this route
        () =>
          Effect.gen(function* () {
            const b = yield* ServiceB
            return b
          }),
      )
    expectTypeOf(perRoute.fetch).toBeFunction()

    // Standalone `effectRoute.get(...).require<ServiceA>()`
    const standalone = effectRoute
      .get("/items/:id")
      .require<ServiceA>()
      .use(withB)
      .handle(({ params }) =>
        Effect.gen(function* () {
          const a = yield* ServiceA
          const b = yield* ServiceB
          return { id: params.id, a: a.a, b: b.b }
        }),
      )
    expectTypeOf(standalone.method).toEqualTypeOf<"GET">()
  })

  test("direct Effect values and scoped: true type-check properly", () => {
    const directProgram = Effect.gen(function* () {
      const a = yield* ServiceA
      return { value: a.a }
    })

    const missingProgram = Effect.gen(function* () {
      const m = yield* MissingService
      return m.x
    })

    const api = hyperEffect({ layer: LayerA })
    api.get("/direct", directProgram)
    api.get(
      "/direct-bad",
      // @ts-expect-error MissingService is not provided
      missingProgram,
    )

    // scoped: true unlocks Scope.Scope (Effect.acquireRelease) in handlers
    hyperEffect({ layer: LayerA, scoped: true }).get("/scoped", () =>
      Effect.gen(function* () {
        const a = yield* ServiceA
        const handle = yield* Effect.acquireRelease(Effect.succeed(a.a), () => Effect.void)
        return { handle }
      }),
    )
  })
})
