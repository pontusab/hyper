/**
 * Compile-time assertions via expect-type. Run with `bun check`.
 * These files are excluded from runtime tests and only sanity-check
 * that schema → ctx inference flows.
 */
import { expectTypeOf } from "expect-type"
import type { PathParams } from "../routing/hyper.ts"
import { route } from "../index.ts"
import type { StandardSchemaV1 } from "../schema/standard.ts"

type Obj<T> = StandardSchemaV1<unknown, T>

const bodySchema: Obj<{ email: string }> = null as unknown as Obj<{ email: string }>

const r = route
  .post("/users")
  .body(bodySchema)
  .handle(({ body }) => {
    expectTypeOf(body).toEqualTypeOf<{ email: string }>()
    return { id: 1 }
  })

expectTypeOf(r.method).toEqualTypeOf<"POST">()
expectTypeOf(r.path).toEqualTypeOf<string>()

// params flow
const paramSchema: Obj<{ id: string }> = null as unknown as Obj<{ id: string }>
const g = route
  .get("/users/:id")
  .params(paramSchema)
  .handle(({ params }) => {
    expectTypeOf(params).toEqualTypeOf<{ id: string }>()
    return { id: params.id }
  })

expectTypeOf(g.method).toEqualTypeOf<"GET">()

// PathParams<P> mirrors the runtime grammar.
expectTypeOf<PathParams<"/users">>().toEqualTypeOf<Record<string, never>>()
expectTypeOf<PathParams<"/users/:id">>().toEqualTypeOf<{ id: string }>()
expectTypeOf<PathParams<"/users/:id/posts/:postId">>().toEqualTypeOf<{
  id: string
  postId: string
}>()
// Mixed segments: literal chars end the param name.
expectTypeOf<PathParams<"/r/:slug.json">>().toEqualTypeOf<{ slug: string }>()
expectTypeOf<PathParams<"/r/:name@:version.json">>().toEqualTypeOf<{
  name: string
  version: string
}>()
expectTypeOf<PathParams<"/v:version/users">>().toEqualTypeOf<{ version: string }>()
expectTypeOf<PathParams<"/posts/:y-:m-:d">>().toEqualTypeOf<{
  y: string
  m: string
  d: string
}>()

// Mixed segments flow through the Hyper verb-shortcut handler ctx too.
import { Hyper } from "../routing/hyper.ts"
import {
  type TypedResponse,
  app,
  badRequest,
  created,
  invoke,
  noContent,
  notFound,
  ok,
  testApp,
  toClientManifest,
  toMCPManifest,
  toOpenAPI,
} from "../index.ts"

const _verbCheck = new Hyper().get("/r/:name@:version.json", ({ params }) => {
  expectTypeOf(params).toEqualTypeOf<{ name: string; version: string }>()
  return { name: params.name, version: params.version }
})
void _verbCheck

// Full RouteBuilder chain: params + query + body + headers -> HandlerCtx
const querySchema: Obj<{ page: number }> = null as unknown as Obj<{ page: number }>
const headersSchema: Obj<{ "x-req-id": string }> = null as unknown as Obj<{ "x-req-id": string }>
const fullRoute = route
  .put("/users/:id")
  .params(paramSchema)
  .query(querySchema)
  .body(bodySchema)
  .headers(headersSchema)
  .handle(({ params, query, body, headers }) => {
    expectTypeOf(params).toEqualTypeOf<{ id: string }>()
    expectTypeOf(query).toEqualTypeOf<{ page: number }>()
    expectTypeOf(body).toEqualTypeOf<{ email: string }>()
    expectTypeOf(headers).toEqualTypeOf<{ "x-req-id": string }>()
    return ok({ updated: true })
  })
expectTypeOf(fullRoute.method).toEqualTypeOf<"PUT">()

// TypedResponse<Status, Body> narrowing on response helpers
expectTypeOf(ok({ ok: true })).toEqualTypeOf<TypedResponse<200, { ok: boolean }>>()
expectTypeOf(created({ id: "1" })).toEqualTypeOf<TypedResponse<201, { id: string }>>()
expectTypeOf(noContent()).toEqualTypeOf<TypedResponse<204, null>>()
expectTypeOf(notFound({ code: "missing" })).toEqualTypeOf<TypedResponse<404, { code: string }>>()
expectTypeOf(badRequest({ code: "bad" })).toEqualTypeOf<TypedResponse<400, { code: string }>>()

// Standalone tooling accepts both HyperApp and Hyper (AppLike)
const builtApp = app({ routes: [r, g] })
const fluentApp = new Hyper().use([r, g])

const _toolingCheck = () => {
  void invoke(builtApp, { method: "GET", path: "/users/:id", params: { id: "1" } })
  void invoke(fluentApp, { method: "GET", path: "/users/:id", params: { id: "1" } })
  void testApp(builtApp, { decorate: () => ({ test: true }) })
  void testApp(fluentApp, { decorate: () => ({ test: true }) })
  void toOpenAPI(builtApp, { title: "t", version: "1.0.0" })
  void toOpenAPI(fluentApp, { title: "t", version: "1.0.0" })
  void toOpenAPI([r, g], { title: "t", version: "1.0.0" })
  void toMCPManifest(builtApp)
  void toMCPManifest(fluentApp)
  void toClientManifest(builtApp)
  void toClientManifest(fluentApp)
}
void _toolingCheck
