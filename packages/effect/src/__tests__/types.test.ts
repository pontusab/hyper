/**
 * Compile-time type safety tests for `@hyper/effect`.
 *
 * Verifies:
 *  - Direct `function*` handlers infer `params`, `body`, `ctx`, `RMissing`, and `E`.
 *  - Bottom-up service inference across routes, `effectProvide`, and mounted sub-apps.
 *  - Missing services are rejected at compile time on `.build()`, `.listen()`, and `serveEffect()`.
 *  - Internal middleware-provided services (e.g. `CurrentUser`) do NOT leak out of sub-apps.
 *  - `.catchTags()` and `.catchTag()` infer exact error types from `E` without annotations.
 *  - `.provide()` satisfies `RMissing` whether called at the top or bottom of the chain.
 */

import { describe, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { Context, Data, Effect, Layer, Schema } from "effect"
import { expectTypeOf } from "expect-type"
import {
  HyperContext,
  HyperRequest,
  effectMiddleware,
  effectPlugin,
  effectProvide,
  effectRoute,
  hyperEffect,
  serveEffect,
} from "../index.ts"

class ServiceA extends Context.Service<ServiceA, { readonly a: string }>()("type-test/A") {}
class ServiceB extends Context.Service<ServiceB, { readonly b: number }>()("type-test/B") {}
class CurrentUser extends Context.Service<CurrentUser, { readonly id: string }>()(
  "type-test/User",
) {}
class MissingService extends Context.Service<MissingService, { readonly x: boolean }>()(
  "type-test/Missing",
) {}

class ItemNotFound extends Data.TaggedError("ItemNotFound")<{ readonly itemId: string }> {}
class ConflictError extends Data.TaggedError("ConflictError")<{ readonly key: string }> {}

const LayerA = Layer.succeed(ServiceA, { a: "ok" })
const LayerB = Layer.succeed(ServiceB, { b: 42 })

describe("@hyper/effect — type safety", () => {
  test("infers Ctx, params, Effect Schema body, and services in function* handlers", () => {
    const BodySchema = Schema.Struct({
      email: Schema.String,
      count: Schema.Number,
    })

    const app = new Hyper()
      .decorate(() => ({ requestOrigin: "api" as const }))
      .use(effectPlugin({ layer: LayerA }))
      .provide(LayerB)
      .post("/users/:userId", { body: BodySchema }, function* ({ params, body, ctx }) {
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
      })

    expectTypeOf(app.build().fetch).toBeFunction()
  })

  test("rejects unsatisfied Effect services at compile time on build/listen/serveEffect", () => {
    const okApp = hyperEffect({ layer: LayerA }).get("/ok", function* () {
      const a = yield* ServiceA
      return a.a
    })
    expectTypeOf(okApp.build().fetch).toBeFunction()

    const incomplete = hyperEffect({ layer: LayerA }).get("/bad", function* () {
      const m = yield* MissingService
      return m.x
    })

    // @ts-expect-error MissingService is unsatisfied in RMissing
    const _cannotBuild = () => incomplete.build()
    // @ts-expect-error MissingService is unsatisfied in RMissing
    const _cannotReady = () => incomplete.ready()
    // @ts-expect-error MissingService is unsatisfied in RMissing
    const _cannotListen = () => incomplete.listen(0)
    // @ts-expect-error MissingService is unsatisfied in RMissing
    const _cannotServe = () => serveEffect(incomplete)
    // @ts-expect-error MissingService is unsatisfied in RMissing
    const _cannotFetch = () => incomplete.fetch(new Request("http://local/bad"))
    void _cannotBuild
    void _cannotReady
    void _cannotListen
    void _cannotServe
    void _cannotFetch

    // Satisfying MissingService via .provide() at the bottom unlocks .build() and .ready()!
    const satisfied = incomplete.provideService(MissingService, { x: true })
    expectTypeOf(satisfied.build().fetch).toBeFunction()
    expectTypeOf(satisfied.ready).toBeFunction()
  })

  test("effectProvide + modular sub-app bottom-up inference + auto-typed catchTags", () => {
    const withUser = effectProvide(CurrentUser, function* ({ req }) {
      const a = yield* ServiceA
      if (!req.headers.get("authorization")) {
        return yield* new ConflictError({ key: a.a })
      }
      return { id: a.a }
    })

    // Zero manual annotations on sub-app!
    const sub = hyperEffect()
      .get("/:id", function* ({ params }) {
        const b = yield* ServiceB
        if (params.id === "0") return yield* new ItemNotFound({ itemId: params.id })
        return { id: params.id, b: b.b }
      })
      .use(withUser)
      .post("/", function* () {
        const user = yield* CurrentUser
        return { userId: user.id }
      })

    // Mounting sub on a root app missing ServiceB cannot build
    const missingB = hyperEffect({ layer: LayerA }).use("/items", sub)
    // @ts-expect-error ServiceB required by sub is still missing
    const _badSubBuild = () => missingB.build()
    void _badSubBuild

    // Mounting sub and providing LayerA + LayerB satisfies everything (CurrentUser stays internal!)
    const full = hyperEffect()
      .use("/items", sub)
      .catchTags({
        ItemNotFound: (e) => {
          expectTypeOf(e).toEqualTypeOf<ItemNotFound>()
          return { status: 404, code: "not_found", message: e.itemId }
        },
        ConflictError: (e) => {
          expectTypeOf(e).toEqualTypeOf<ConflictError>()
          return { status: 409, code: "conflict", message: e.key }
        },
      })
      .provide(Layer.mergeAll(LayerA, LayerB))

    expectTypeOf(full.build().fetch).toBeFunction()
  })

  test("per-route middleware, standalone effectRoute, direct Effect values, and scoped: true", () => {
    const withB = effectMiddleware<ServiceA, ServiceB>(function* ({ next }) {
      const a = yield* ServiceA
      return yield* next().pipe(Effect.provideService(ServiceB, { b: a.a.length }))
    })

    // Per-route `{ use: [withB] }` satisfies ServiceB only for that route
    const perRouteOk = hyperEffect({ layer: LayerA }).get(
      "/with-b",
      { use: [withB] },
      function* () {
        const b = yield* ServiceB
        expectTypeOf(b).toEqualTypeOf<{ readonly b: number }>()
        return b
      },
    )
    expectTypeOf(perRouteOk.build().fetch).toBeFunction()

    const perRouteMissing = hyperEffect({ layer: LayerA }).get("/without-b", function* () {
      const b = yield* ServiceB
      return b
    })
    // @ts-expect-error ServiceB was not provided on this route
    const _perRouteBad = () => perRouteMissing.build()
    void _perRouteBad

    // Standalone effectRoute with generator handler
    const standalone = effectRoute
      .get("/items/:id")
      .require<ServiceA>()
      .use(withB)
      .handle(function* ({ params }) {
        const a = yield* ServiceA
        const b = yield* ServiceB
        return { id: params.id, a: a.a, b: b.b }
      })
    expectTypeOf(standalone.method).toEqualTypeOf<"GET">()

    // Direct Effect values & scoped: true
    const directProgram = Effect.gen(function* () {
      const a = yield* ServiceA
      return { value: a.a }
    })
    const missingProgram = Effect.gen(function* () {
      const m = yield* MissingService
      return m.x
    })

    expectTypeOf(
      hyperEffect({ layer: LayerA }).get("/direct", directProgram).build().fetch,
    ).toBeFunction()
    const badDirect = hyperEffect({ layer: LayerA }).get("/direct-bad", missingProgram)
    // @ts-expect-error MissingService is not provided
    const _badDirectBuild = () => badDirect.build()
    void _badDirectBuild

    const scopedApp = hyperEffect({ layer: LayerA, scoped: true }).get("/scoped", function* () {
      const a = yield* ServiceA
      const handle = yield* Effect.acquireRelease(Effect.succeed(a.a), () => Effect.void)
      return { handle }
    })
    expectTypeOf(scopedApp.build().fetch).toBeFunction()

    // Forgetting `yield*` on a returned Effect inside `function*` is a compile-time error!
    hyperEffect({ layer: LayerA }).get(
      "/forgot-yield",
      // @ts-expect-error cannot return an unyielded Effect from a generator handler
      function* () {
        const a = yield* ServiceA
        return Effect.succeed(a.a)
      },
    )

    // Scoped `effectProvide` (using Effect.acquireRelease) requires `scoped: true` at compile time!
    const withTx = effectProvide(ServiceB, function* () {
      const a = yield* ServiceA
      return yield* Effect.acquireRelease(Effect.succeed({ b: a.a.length }), () => Effect.void)
    })
    const missingScope = hyperEffect({ layer: LayerA })
      .use(withTx)
      .get("/tx", function* () {
        const tx = yield* ServiceB
        return tx
      })
    // @ts-expect-error Scope.Scope is missing because scoped: true was not enabled
    const _missingScopeBuild = () => missingScope.build()
    void _missingScopeBuild

    const withScope = hyperEffect({ layer: LayerA, scoped: true })
      .use(withTx)
      .get("/tx", function* () {
        const tx = yield* ServiceB
        return tx
      })
    expectTypeOf(withScope.build().fetch).toBeFunction()
  })
})
