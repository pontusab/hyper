import { describe, expect, test } from "bun:test"
import {
  Hyper,
  app,
  clientIp,
  created,
  group,
  notFound,
  ok,
  route,
  tagMiddleware,
} from "@hyper/core"
import { generate as generateOpenAPI } from "@hyper/openapi"
import { Cause, Context, Data, Effect, Layer, ManagedRuntime, Option, Schema, Stream } from "effect"
import {
  HttpError,
  HyperContext,
  HyperHandlerContext,
  HyperRequest,
  HyperServer,
  TaggedHttpError,
  effectHandler,
  effectMiddleware,
  effectPlugin,
  effectProvide,
  effectRoute,
  effectSchema,
  effectSchemaConverter,
  effectSse,
  effectStream,
  httpError,
  hyperEffect,
  serveEffect,
  serverLayer,
} from "../index.ts"

// ---------------------------------------------------------------------------
// Shared test domain services & errors
// ---------------------------------------------------------------------------

class UserNotFound extends Data.TaggedError("UserNotFound")<{ readonly id: string }> {}

class ForbiddenAction extends TaggedHttpError("ForbiddenAction", {
  status: 403,
  code: "forbidden_action",
  message: (f) => `Action '${String(f.action)}' is forbidden.`,
  why: "Caller lacks the required permission.",
  fix: "Authenticate with an elevated role.",
})<{ readonly action: string }> {}

interface ConfigShape {
  readonly prefix: string
}
class AppConfigService extends Context.Service<AppConfigService, ConfigShape>()(
  "test/AppConfigService",
) {}

interface UserRecord {
  readonly id: string
  readonly name: string
}
interface UserRepoShape {
  readonly findById: (id: string) => Effect.Effect<UserRecord, UserNotFound>
  readonly create: (name: string) => Effect.Effect<UserRecord>
}
class UserRepo extends Context.Service<UserRepo, UserRepoShape>()("test/UserRepo") {}

interface CurrentUserShape {
  readonly id: string
  readonly role: string
}
class CurrentUser extends Context.Service<CurrentUser, CurrentUserShape>()("test/CurrentUser") {}

const makeRepoLayer = (seed: Record<string, UserRecord> = { "1": { id: "1", name: "Ada" } }) => {
  const store = new Map<string, UserRecord>(Object.entries(seed))
  let nextId = store.size + 1
  return Layer.succeed(UserRepo, {
    findById: (id) =>
      Effect.suspend(() => {
        const found = store.get(id)
        return found ? Effect.succeed(found) : Effect.fail(new UserNotFound({ id }))
      }),
    create: (name) =>
      Effect.sync(() => {
        const rec: UserRecord = { id: String(nextId++), name }
        store.set(rec.id, rec)
        return rec
      }),
  })
}

// ---------------------------------------------------------------------------
// 1. Plugin opt-in & sync fast path
// ---------------------------------------------------------------------------

describe("@hyper/effect — plugin & fast path", () => {
  test("new Hyper().use(effectPlugin()) executes sync Effects with ZERO Promise allocation", () => {
    const server = new Hyper()
      .use(effectPlugin())
      .get("/sync", () => Effect.succeed({ ok: true }))
      .get("/plain", () => "plain")
      .get("/static", "STATIC")

    // Sync Effect returns Response synchronously (not a Promise)!
    const syncRes = server.fetch(new Request("http://local/sync"))
    expect(syncRes).toBeInstanceOf(Response)
    expect((syncRes as Response).status).toBe(200)

    // Plain Hyper route stays synchronous too
    const plainRes = server.fetch(new Request("http://local/plain"))
    expect(plainRes).toBeInstanceOf(Response)
    expect((plainRes as Response).status).toBe(200)

    // Static string shortcut stays kind="static" for Bun native serving
    const staticRoute = server.routeList.find((r) => r.path === "/static")
    expect(staticRoute?.kind).toBe("static")
    expect(staticRoute?.staticResponse).toBeInstanceOf(Response)
  })

  test("app({ plugins: [effectPlugin()] }) works with the functional app() API", async () => {
    const getUser = route.get("/users/:id").handle(
      ({ params }) =>
        Effect.gen(function* () {
          const repo = yield* UserRepo
          return yield* repo.findById((params as { id: string }).id)
        }) as unknown as object,
    )

    const built = app({
      routes: [getUser],
      plugins: [
        effectPlugin({
          layer: makeRepoLayer(),
          errors: {
            UserNotFound: (e: UserNotFound) => ({
              status: 404,
              code: "user_not_found",
              message: `User ${e.id} not found`,
            }),
          },
        }),
      ],
    })

    const resOk = await built.fetch(new Request("http://local/users/1"))
    expect(resOk.status).toBe(200)
    expect(await resOk.json()).toEqual({ id: "1", name: "Ada" })

    const res404 = await built.fetch(new Request("http://local/users/999"))
    expect(res404.status).toBe(404)
    expect(await res404.json()).toEqual({
      error: { status: 404, code: "user_not_found", message: "User 999 not found" },
    })
  })

  test("hyperEffect() shorthand supports prefix, Layers, and all HTTP verbs", async () => {
    const api = hyperEffect({ prefix: "/api", layer: makeRepoLayer() })
      .get("/users/:id", ({ params }) =>
        Effect.gen(function* () {
          const repo = yield* UserRepo
          return yield* repo.findById(params.id)
        }),
      )
      .post("/users", ({ body }) =>
        Effect.gen(function* () {
          const repo = yield* UserRepo
          const createdUser = yield* repo.create((body as { name: string }).name)
          return created(createdUser)
        }),
      )

    const r1 = await api.fetch(new Request("http://local/api/users/1"))
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ id: "1", name: "Ada" })

    const r2 = await api.fetch(
      new Request("http://local/api/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Grace" }),
      }),
    )
    expect(r2.status).toBe(201)
    expect(await r2.json()).toEqual({ id: "2", name: "Grace" })
  })
})

// ---------------------------------------------------------------------------
// 2. Layers, DI (.provide / .provideService / ManagedRuntime / disposal)
// ---------------------------------------------------------------------------

describe("@hyper/effect — Layers, DI & lifecycle", () => {
  test(".provide() supports dependent layers and .provideService() injects singletons", async () => {
    const ConfigLive = Layer.succeed(AppConfigService, { prefix: "HELLO" })
    const RepoDependingOnConfig = Layer.effect(
      UserRepo,
      Effect.gen(function* () {
        const cfg = yield* AppConfigService
        return {
          findById: (id) => Effect.succeed({ id, name: `${cfg.prefix}:${id}` }),
          create: (name) => Effect.succeed({ id: "new", name: `${cfg.prefix}:${name}` }),
        }
      }),
    )

    const server = new Hyper()
      .use(effectPlugin())
      .provide(ConfigLive)
      .provide(RepoDependingOnConfig)
      .get("/greet/:id", ({ params }) =>
        Effect.gen(function* () {
          const repo = yield* UserRepo
          const cfg = yield* AppConfigService
          const user = yield* repo.findById(params.id)
          return { prefix: cfg.prefix, user }
        }),
      )

    const res = await server.fetch(new Request("http://local/greet/42"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      prefix: "HELLO",
      user: { id: "42", name: "HELLO:42" },
    })

    // Second request uses cachedContext synchronously (zero Promise!)
    const syncRes = server.fetch(new Request("http://local/greet/42"))
    expect(syncRes).toBeInstanceOf(Response)
  })

  test(".provideService() works cleanly without Layer.succeed", async () => {
    const server = new Hyper()
      .use(effectPlugin())
      .provideService(AppConfigService, { prefix: "DIRECT" })
      .get("/cfg", () =>
        Effect.gen(function* () {
          const cfg = yield* AppConfigService
          return cfg.prefix
        }),
      )

    const res = await server.fetch(new Request("http://local/cfg"))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("DIRECT")
  })

  test("scoped Layer finalizers execute on app.close()", async () => {
    let acquired = 0
    let released = 0

    const ScopedConfig = Layer.effect(
      AppConfigService,
      Effect.acquireRelease(
        Effect.sync(() => {
          acquired += 1
          return { prefix: "SCOPED" }
        }),
        () =>
          Effect.sync(() => {
            released += 1
          }),
      ),
    )

    const server = new Hyper().use(effectPlugin({ layer: ScopedConfig })).get("/check", () =>
      Effect.gen(function* () {
        const cfg = yield* AppConfigService
        return cfg.prefix
      }),
    )

    const res = await server.fetch(new Request("http://local/check"))
    expect(await res.text()).toBe("SCOPED")
    expect(acquired).toBe(1)
    expect(released).toBe(0)

    await server.close()
    expect(released).toBe(1)
  })

  test("external caller-owned ManagedRuntime is reused and NOT disposed by app.close()", async () => {
    let released = 0
    const ScopedConfig = Layer.effect(
      AppConfigService,
      Effect.acquireRelease(Effect.succeed({ prefix: "EXTERNAL" }), () =>
        Effect.sync(() => {
          released += 1
        }),
      ),
    )
    const externalRuntime = ManagedRuntime.make(ScopedConfig)

    const server = new Hyper().use(effectPlugin({ runtime: externalRuntime })).get("/ext", () =>
      Effect.gen(function* () {
        const cfg = yield* AppConfigService
        return cfg.prefix
      }),
    )

    const res = await server.fetch(new Request("http://local/ext"))
    expect(await res.text()).toBe("EXTERNAL")

    await server.close()
    expect(released).toBe(0)

    await externalRuntime.dispose()
    expect(released).toBe(1)
  })

  test("request-scoped services (HyperRequest, HyperContext, HyperHandlerContext) are yieldable", async () => {
    const readHeaderDeep = Effect.gen(function* () {
      const req = yield* HyperRequest
      const ctx = yield* HyperContext
      const hctx = yield* HyperHandlerContext
      return {
        custom: req.headers.get("x-custom"),
        role: (ctx as { role?: string }).role,
        id: hctx.params.id,
      }
    })

    const server = new Hyper()
      .decorate(() => ({ role: "admin" }))
      .use(effectPlugin())
      .get("/deep/:id", () => readHeaderDeep)

    const res = await server.fetch(
      new Request("http://local/deep/77", { headers: { "x-custom": "hello-effect" } }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ custom: "hello-effect", role: "admin", id: "77" })
  })
})

// ---------------------------------------------------------------------------
// 3. Typed Errors, TaggedHttpError, HttpError, Defects & Interruption
// ---------------------------------------------------------------------------

describe("@hyper/effect — errors, defects & interruption", () => {
  test("maps Data.TaggedError via errors map (status number & function), .catchTag, HttpError, TaggedHttpError, and Response", async () => {
    class ConflictErr extends Data.TaggedError("ConflictErr")<{ readonly key: string }> {}
    class CustomDomainErr extends Data.TaggedError("CustomDomainErr")<{
      readonly detail: string
    }> {}

    const server = new Hyper()
      .use(
        effectPlugin({
          layer: makeRepoLayer(),
          errors: {
            ConflictErr: 409,
          },
        }),
      )
      .catchTag("UserNotFound", (e: UserNotFound) => notFound({ code: "missing_user", id: e.id }))
      .catchError((err) => {
        if (err instanceof CustomDomainErr) {
          return { status: 422, code: "domain_invalid", message: err.detail }
        }
        return undefined
      })
      .catchDefect((defect) => ({
        status: 500,
        code: "mapped_defect",
        message: defect instanceof Error ? `caught: ${defect.message}` : "defect",
      }))
      .get("/not-found/:id", ({ params }) =>
        Effect.gen(function* () {
          const repo = yield* UserRepo
          return yield* repo.findById(params.id)
        }),
      )
      .get("/conflict", () => Effect.fail(new ConflictErr({ key: "email" })))
      .get("/tagged-http", () =>
        Effect.gen(function* () {
          return yield* new ForbiddenAction({ action: "delete_org" })
        }),
      )
      .get("/http-err", () =>
        Effect.gen(function* () {
          return yield* httpError({
            status: 402,
            code: "payment_required",
            message: "Upgrade plan",
            why: "Free quota exhausted.",
            fix: "Add a payment method.",
          })
        }),
      )
      .get("/response-fail", () => Effect.fail(notFound({ code: "direct_response" })))
      .get("/custom-err", () => Effect.fail(new CustomDomainErr({ detail: "bad state" })))
      .get("/defect", () => Effect.die(new Error("boom")))

    const r1 = await server.fetch(new Request("http://local/not-found/99"))
    expect(r1.status).toBe(404)
    expect(await r1.json()).toEqual({ code: "missing_user", id: "99" })

    const r2 = await server.fetch(new Request("http://local/conflict"))
    expect(r2.status).toBe(409)
    const b2 = (await r2.json()) as { error: { status: number; code: string } }
    expect(b2.error.status).toBe(409)
    expect(b2.error.code).toBe("conflict_err")

    const r3 = await server.fetch(new Request("http://local/tagged-http"))
    expect(r3.status).toBe(403)
    expect(await r3.json()).toEqual({
      error: {
        status: 403,
        code: "forbidden_action",
        message: "Action 'delete_org' is forbidden.",
        why: "Caller lacks the required permission.",
        fix: "Authenticate with an elevated role.",
      },
    })

    const r4 = await server.fetch(new Request("http://local/http-err"))
    expect(r4.status).toBe(402)
    expect(await r4.json()).toEqual({
      error: {
        status: 402,
        code: "payment_required",
        message: "Upgrade plan",
        why: "Free quota exhausted.",
        fix: "Add a payment method.",
      },
    })

    const r5 = await server.fetch(new Request("http://local/response-fail"))
    expect(r5.status).toBe(404)
    expect(await r5.json()).toEqual({ code: "direct_response" })

    const r6 = await server.fetch(new Request("http://local/custom-err"))
    expect(r6.status).toBe(422)
    expect(await r6.json()).toEqual({
      error: { status: 422, code: "domain_invalid", message: "bad state" },
    })

    const r7 = await server.fetch(new Request("http://local/defect"))
    expect(r7.status).toBe(500)
    expect(await r7.json()).toEqual({
      error: { status: 500, code: "mapped_defect", message: "caught: boom" },
    })
  })

  test("unmapped defect never leaks internal message onto the wire", async () => {
    const server = new Hyper()
      .use(effectPlugin())
      .get("/die", () => Effect.die(new Error("SECRET_DB_PASSWORD")))

    const res = await server.fetch(new Request("http://local/die"))
    expect(res.status).toBe(500)
    const text = await res.text()
    expect(text).not.toContain("SECRET_DB_PASSWORD")
  })

  test("aborting Request signal interrupts running Effect fiber and runs finalizers", async () => {
    let interrupted = false

    const server = new Hyper().use(effectPlugin()).get("/slow", () =>
      Effect.sleep("10 seconds").pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true
          }),
        ),
        Effect.as("done"),
      ),
    )

    const ctrl = new AbortController()
    const promise = server.fetch(new Request("http://local/slow", { signal: ctrl.signal }))
    await Bun.sleep(15)
    ctrl.abort()

    const res = await promise
    expect(res.status).toBe(499)
    expect(interrupted).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 4. Effect Schema validation + OpenAPI conversion
// ---------------------------------------------------------------------------

describe("@hyper/effect — Effect Schema & OpenAPI", () => {
  test("accepts raw Effect Schema in params, query, body, and headers with coercion & 400 validation errors", async () => {
    const Params = Schema.Struct({ id: Schema.NumberFromString })
    const Query = Schema.Struct({ verbose: Schema.optional(Schema.String) })
    const Body = Schema.Struct({
      name: Schema.NonEmptyString,
      age: Schema.Number,
    })

    const server = new Hyper()
      .use(effectPlugin())
      .post("/items/:id", { params: Params, query: Query, body: Body }, ({ params, query, body }) =>
        Effect.succeed({ id: params.id, doubled: params.id * 2, verbose: query.verbose, body }),
      )

    const okRes = await server.fetch(
      new Request("http://local/items/21?verbose=1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Ada", age: 30 }),
      }),
    )
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({
      id: 21,
      doubled: 42,
      verbose: "1",
      body: { name: "Ada", age: 30 },
    })

    const badRes = await server.fetch(
      new Request("http://local/items/21", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "", age: "nope" }),
      }),
    )
    expect(badRes.status).toBe(400)
    const badJson = (await badRes.json()) as { error: { code: string } }
    expect(badJson.error.code).toBe("validation_failed")
  })

  test("effectSchema() works on plain Hyper apps and effectSchemaConverter projects OpenAPI 3.1", async () => {
    const CreateBody = Schema.Struct({
      title: Schema.String,
      done: Schema.Boolean,
    })

    const plainApp = new Hyper().post("/todos", { body: effectSchema(CreateBody) }, ({ body }) =>
      created(body),
    )

    const res = await plainApp.fetch(
      new Request("http://local/todos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Ship Effect", done: true }),
      }),
    )
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ title: "Ship Effect", done: true })

    const doc = generateOpenAPI(plainApp.build(), {
      title: "Effect API",
      version: "1.0.0",
      converters: [effectSchemaConverter],
    })
    const postOp = (doc.paths["/todos"] as Record<string, unknown>).post as {
      requestBody: { content: { "application/json": { schema: Record<string, unknown> } } }
    }
    const schema = postOp.requestBody.content["application/json"].schema
    expect(schema.type).toBe("object")
    expect(schema.properties).toEqual({
      title: { type: "string" },
      done: { type: "boolean" },
    })
    expect(schema.required).toEqual(["title", "done"])

    // Zero-config OpenAPI 3.2.0 via built-in Standard JSON Schema v1 (no converters needed!)
    const zeroConfigDoc = generateOpenAPI(plainApp.build(), {
      title: "Effect API 3.2",
      version: "2.0.0",
      openapiVersion: "3.2.0",
    })
    expect(zeroConfigDoc.openapi).toBe("3.2.0")
    expect(zeroConfigDoc.jsonSchemaDialect).toBe("https://json-schema.org/draft/2020-12/schema")
    const zcSchema = (
      (zeroConfigDoc.paths["/todos"] as Record<string, unknown>).post as {
        requestBody: { content: { "application/json": { schema: Record<string, unknown> } } }
      }
    ).requestBody.content["application/json"].schema
    expect(zcSchema.$schema).toBeUndefined()
    expect(zcSchema.properties).toEqual({
      title: { type: "string" },
      done: { type: "boolean" },
    })

    // Recursive Effect v4 Schema.suspend hoists $defs to components.schemas with valid pointers
    interface TreeNode {
      readonly label: string
      readonly children: readonly TreeNode[]
    }
    const TreeNodeSchema = Schema.Struct({
      label: Schema.String,
      children: Schema.Array(Schema.suspend((): Schema.Codec<TreeNode> => TreeNodeSchema)),
    })
    const recApp = hyperEffect().post(
      "/trees",
      { body: TreeNodeSchema, meta: { name: "trees.create" } },
      ({ body }) => Effect.succeed(body),
    )
    const recDoc = generateOpenAPI(recApp.build(), {
      title: "Recursive Effect API",
      version: "1.0.0",
      openapiVersion: "3.2.0",
    })
    const recJson = JSON.stringify(recDoc)
    expect(recJson).not.toContain("#/$defs/")
    expect(recJson).not.toContain('"$schema"')
    expect(recDoc.components?.schemas).toBeDefined()
    const bodyRef = (
      (recDoc.paths["/trees"] as Record<string, unknown>).post as {
        requestBody: { content: { "application/json": { schema: { $ref?: string } } } }
      }
    ).requestBody.content["application/json"].schema.$ref
    expect(bodyRef?.startsWith("#/components/schemas/")).toBe(true)
    const key = bodyRef!.slice("#/components/schemas/".length)
    expect(recDoc.components?.schemas?.[key]).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// 5. Effect middleware (single-fiber service provision + short-circuit)
// ---------------------------------------------------------------------------

describe("@hyper/effect — effectMiddleware", () => {
  test("provides request-scoped Effect service into downstream Effect handler in the same fiber", async () => {
    const withAuth = effectMiddleware<never, CurrentUser>(({ req, next }) =>
      Effect.gen(function* () {
        const token = req.headers.get("authorization")
        if (token !== "Bearer secret") {
          return yield* new HttpError({
            status: 401,
            code: "unauthorized",
            message: "Missing or invalid bearer token.",
          })
        }
        const user: CurrentUserShape = { id: "u_1", role: "owner" }
        return yield* next().pipe(Effect.provideService(CurrentUser, user))
      }),
    )

    const server = new Hyper()
      .use(effectPlugin())
      .use(withAuth)
      .get("/me", () =>
        Effect.gen(function* () {
          const me = yield* CurrentUser
          return { me }
        }),
      )

    const unauth = await server.fetch(new Request("http://local/me"))
    expect(unauth.status).toBe(401)

    const authed = await server.fetch(
      new Request("http://local/me", { headers: { authorization: "Bearer secret" } }),
    )
    expect(authed.status).toBe(200)
    expect(await authed.json()).toEqual({ me: { id: "u_1", role: "owner" } })
  })
})

// ---------------------------------------------------------------------------
// 6. effectRoute, effectHandler, sub-apps, withLayer() testing
// ---------------------------------------------------------------------------

describe("@hyper/effect — effectRoute, effectHandler, composition & withLayer", () => {
  test("effectHandler opts a single route into Effect on a plain Hyper app", async () => {
    const plain = new Hyper()
      .get("/fast", () => "fast")
      .get(
        "/user/:id",
        effectHandler(
          ({ params }) =>
            Effect.gen(function* () {
              const repo = yield* UserRepo
              return yield* repo.findById(params.id)
            }),
          {
            layer: makeRepoLayer(),
            errors: { UserNotFound: 404 },
          },
        ),
      )

    expect(await (await plain.fetch(new Request("http://local/fast"))).text()).toBe("fast")
    const r = await plain.fetch(new Request("http://local/user/1"))
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ id: "1", name: "Ada" })
    const r404 = await plain.fetch(new Request("http://local/user/404"))
    expect(r404.status).toBe(404)
  })

  test("effectRoute builds modular routes usable in group(), plain Hyper, and EffectHyper", async () => {
    const standalone = effectRoute
      .get("/standalone/:id")
      .params(Schema.Struct({ id: Schema.String }))
      .provide(makeRepoLayer())
      .catchTag("UserNotFound", 404)
      .handle(({ params }) =>
        Effect.gen(function* () {
          const repo = yield* UserRepo
          return yield* repo.findById(params.id)
        }),
      )

    const deferred = effectRoute.get("/shared/:id").handle(
      ({ params }) =>
        Effect.gen(function* () {
          const repo = yield* UserRepo
          return yield* repo.findById(params.id)
        }) as Effect.Effect<UserRecord, UserNotFound, never>,
    )

    // Standalone route works on plain Hyper with NO effectPlugin
    const plain = new Hyper().use(group("/v1").add(standalone))
    const r1 = await plain.fetch(new Request("http://local/v1/standalone/1"))
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ id: "1", name: "Ada" })

    // Deferred route inherits app's effectPlugin Layer
    const withPlugin = new Hyper()
      .use(effectPlugin({ layer: makeRepoLayer(), errors: { UserNotFound: 404 } }))
      .use(deferred)
    const r2 = await withPlugin.fetch(new Request("http://local/shared/1"))
    expect(r2.status).toBe(200)
    expect(await r2.json()).toEqual({ id: "1", name: "Ada" })
  })

  test("sub-app mounting works in both directions (plain → effect and effect → plain)", async () => {
    const effectSub = hyperEffect({ prefix: "/users", layer: makeRepoLayer() }).get(
      "/:id",
      ({ params }) =>
        Effect.gen(function* () {
          const repo = yield* UserRepo
          return yield* repo.findById(params.id)
        }),
    )

    const parentPlain = new Hyper().use("/api", effectSub)
    const res1 = await parentPlain.fetch(new Request("http://local/api/users/1"))
    expect(res1.status).toBe(200)
    expect(await res1.json()).toEqual({ id: "1", name: "Ada" })

    const plainSub = new Hyper({ prefix: "/health" }).get("/", () => ok({ up: true }))
    const parentEffect = hyperEffect({ layer: makeRepoLayer() }).use("/sys", plainSub)
    const res2 = await parentEffect.fetch(new Request("http://local/sys/health"))
    expect(res2.status).toBe(200)
    expect(await res2.json()).toEqual({ up: true })
  })

  test(".withLayer() creates an isolated test clone without mutating the original app", async () => {
    const prodApp = hyperEffect({ layer: makeRepoLayer({ "1": { id: "1", name: "ProdUser" } }) })
      .catchTag("UserNotFound", 404)
      .get("/users/:id", ({ params }) =>
        Effect.gen(function* () {
          const repo = yield* UserRepo
          return yield* repo.findById(params.id)
        }),
      )

    const testApp = prodApp.withLayer(makeRepoLayer({ "1": { id: "1", name: "MockUser" } }))

    const mockRes = await testApp.fetch(new Request("http://local/users/1"))
    expect(await mockRes.json()).toEqual({ id: "1", name: "MockUser" })

    const prodRes = await prodApp.fetch(new Request("http://local/users/1"))
    expect(await prodRes.json()).toEqual({ id: "1", name: "ProdUser" })
  })
})

// ---------------------------------------------------------------------------
// 7. Streaming (effectStream & effectSse) + real Bun.serve via serveEffect
// ---------------------------------------------------------------------------

describe("@hyper/effect — streaming & serveEffect", () => {
  test("effectStream and effectSse stream Effect Streams using services from Layer", async () => {
    const server = hyperEffect({ layer: Layer.succeed(AppConfigService, { prefix: "chunk" }) })
      .get("/stream", () =>
        Effect.gen(function* () {
          const cfg = yield* AppConfigService
          return yield* effectStream(Stream.make(`${cfg.prefix}-1:`, `${cfg.prefix}-2`))
        }),
      )
      .get("/events", () =>
        effectSse(
          Stream.make(
            { id: "1", event: "tick", data: { n: 1 } },
            { id: "2", event: "tick", data: "done" },
          ),
        ),
      )

    const r1 = await server.fetch(new Request("http://local/stream"))
    expect(r1.status).toBe(200)
    expect(await r1.text()).toBe("chunk-1:chunk-2")

    const r2 = await server.fetch(new Request("http://local/events"))
    expect(r2.status).toBe(200)
    expect(r2.headers.get("content-type")).toBe("text/event-stream")
    const body = await r2.text()
    expect(body).toContain('id: 1\nevent: tick\ndata: {"n":1}\n\n')
    expect(body).toContain("id: 2\nevent: tick\ndata: done\n\n")
  })

  test("serveEffect runs a real Bun.serve socket and disposes server + Layer on scope exit", async () => {
    let disposed = false
    const ScopedLayer = Layer.effect(
      AppConfigService,
      Effect.acquireRelease(Effect.succeed({ prefix: "LIVE" }), () =>
        Effect.sync(() => {
          disposed = true
        }),
      ),
    )

    const appInst = hyperEffect({ layer: ScopedLayer, trace: true }).get(
      "/hello/:name",
      ({ params }) =>
        Effect.gen(function* () {
          const cfg = yield* AppConfigService
          return `${cfg.prefix}:${params.name}`
        }),
    )

    const responseText = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const srv = yield* serveEffect(appInst, { port: 0, banner: false, drain: false })
          const res = yield* Effect.promise(() => fetch(`http://localhost:${srv!.port}/hello/bun`))
          return yield* Effect.promise(() => res.text())
        }),
      ),
    )

    expect(responseText).toBe("LIVE:bun")
    expect(disposed).toBe(true)
    expect(appInst.server).toBeUndefined()
  })

  test("Effect.fn, .catchTags(), structured concurrency, Effect Schema env, and serverLayer work idiomatically", async () => {
    const EnvSchema = Schema.Struct({
      GREETING: Schema.NonEmptyString,
    })

    const getProfile = Effect.fn("users.getProfile")(function* ({
      params,
    }: {
      readonly params: { readonly id: string }
    }) {
      const repo = yield* UserRepo
      const cfg = yield* AppConfigService
      const [user, extra] = yield* Effect.all(
        [repo.findById(params.id), Effect.succeed(cfg.prefix)],
        { concurrency: "unbounded" },
      )
      return { ...user, tag: extra }
    })

    const api = new Hyper()
      .use(effectPlugin())
      .env({ schema: EnvSchema, source: { GREETING: "hi" } })
      .provide(makeRepoLayer())
      .provideService(AppConfigService, { prefix: "V4" })
      .catchTags({
        UserNotFound: (e: UserNotFound) => ({
          status: 404,
          code: "user_not_found",
          message: `Missing user ${e.id}`,
        }),
      })
      .get("/profiles/:id", getProfile)

    const ServerLive = serverLayer(api, { port: 0, banner: false, drain: false })

    const { okBody, errStatus } = await Effect.runPromise(
      Effect.gen(function* () {
        const srv = yield* HyperServer
        const r1 = yield* Effect.promise(() => fetch(`http://localhost:${srv!.port}/profiles/1`))
        const okBody = yield* Effect.promise(() => r1.json())
        const r2 = yield* Effect.promise(() => fetch(`http://localhost:${srv!.port}/profiles/999`))
        return { okBody, errStatus: r2.status }
      }).pipe(Effect.provide(ServerLive)),
    )

    expect(okBody).toEqual({ id: "1", name: "Ada", tag: "V4" })
    expect(errStatus).toBe(404)
    expect(api.server).toBeUndefined()
  })

  test("direct Effect values as handlers (no arrow wrapper needed) and effectRoute.handle(eff)", async () => {
    const getAda = Effect.gen(function* () {
      const repo = yield* UserRepo
      const req = yield* HyperRequest
      return { url: new URL(req.url).pathname, user: yield* repo.findById("1") }
    })

    const directRoute = effectRoute.get("/direct-route").handle(getAda)

    const api = hyperEffect({ layer: makeRepoLayer() }).get("/direct", getAda).use(directRoute)

    const r1 = await api.fetch(new Request("http://local/direct"))
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({
      url: "/direct",
      user: { id: "1", name: "Ada" },
    })

    const r2 = await api.fetch(new Request("http://local/direct-route"))
    expect(r2.status).toBe(200)
    expect(await r2.json()).toEqual({
      url: "/direct-route",
      user: { id: "1", name: "Ada" },
    })
  })

  test("maps built-in Effect Cause errors (NoSuchElementError -> 404, TimeoutError -> 504, IllegalArgumentError -> 400)", async () => {
    const api = hyperEffect()
      .get("/none", () => Effect.fromOption(Option.none()))
      .get("/timeout", () => Effect.sleep("200 millis").pipe(Effect.timeout("5 millis")))
      .get("/illegal", () => Effect.fail(new Cause.IllegalArgumentError("bad arg")))

    const r404 = await api.fetch(new Request("http://local/none"))
    expect(r404.status).toBe(404)
    expect((await r404.json()).error.code).toBe("not_found")

    const r504 = await api.fetch(new Request("http://local/timeout"))
    expect(r504.status).toBe(504)
    expect((await r504.json()).error.code).toBe("request_timeout")

    const r400 = await api.fetch(new Request("http://local/illegal"))
    expect(r400.status).toBe(400)
    expect((await r400.json()).error.code).toBe("illegal_argument")
  })

  test("scoped: true runs per-request Effect.acquireRelease finalizers automatically", async () => {
    const events: string[] = []
    const api = hyperEffect({ scoped: true }).get("/scoped", () =>
      Effect.gen(function* () {
        const res = yield* Effect.acquireRelease(
          Effect.sync(() => {
            events.push("acquire")
            return "handle"
          }),
          () =>
            Effect.sync(() => {
              events.push("release")
            }),
        )
        return { res }
      }),
    )

    const res = await api.fetch(new Request("http://local/scoped"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ res: "handle" })
    expect(events).toEqual(["acquire", "release"])
  })

  test(".provide() chained on top of an external ManagedRuntime preserves external services", async () => {
    const ext = ManagedRuntime.make(makeRepoLayer())
    try {
      const api = hyperEffect({ runtime: ext })
        .provideService(AppConfigService, { prefix: "EXT" })
        .get("/combo/:id", ({ params }) =>
          Effect.gen(function* () {
            const repo = yield* UserRepo
            const cfg = yield* AppConfigService
            const user = yield* repo.findById(params.id)
            return { prefix: cfg.prefix, user }
          }),
        )

      const res = await api.fetch(new Request("http://local/combo/1"))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ prefix: "EXT", user: { id: "1", name: "Ada" } })
      await api.close()
    } finally {
      await ext.dispose()
    }
  })

  test("mounted EffectHyper sub-app shares parent Layer and honors parent.withLayer()", async () => {
    const sub = hyperEffect<UserRepo>({ prefix: "/sub" }).get("/user/:id", ({ params }) =>
      Effect.gen(function* () {
        const repo = yield* UserRepo
        return yield* repo.findById(params.id)
      }),
    )

    const parent = hyperEffect({ layer: makeRepoLayer({ "1": { id: "1", name: "Prod" } }) }).use(
      sub,
    )

    const prodRes = await parent.fetch(new Request("http://local/sub/user/1"))
    expect(prodRes.status).toBe(200)
    expect(await prodRes.json()).toEqual({ id: "1", name: "Prod" })

    const testClone = parent.withLayer(makeRepoLayer({ "1": { id: "1", name: "Mocked" } }))
    const mockRes = await testClone.fetch(new Request("http://local/sub/user/1"))
    expect(mockRes.status).toBe(200)
    expect(await mockRes.json()).toEqual({ id: "1", name: "Mocked" })
    await testClone.dispose?.()
  })

  test("per-route `{ use: [effectMiddleware] }` and `effectRoute.require<R>()` bind to parent Layer", async () => {
    const withUser = effectMiddleware<never, CurrentUser>(({ next }) =>
      next().pipe(Effect.provideService(CurrentUser, { id: "u_9", role: "admin" })),
    )

    const standalone = effectRoute
      .get("/standalone/:id")
      .require<UserRepo>()
      .use(withUser)
      .handle(({ params }) =>
        Effect.gen(function* () {
          const repo = yield* UserRepo
          const me = yield* CurrentUser
          return ok({ by: me.id, user: yield* repo.findById(params.id) })
        }),
      )

    const api = hyperEffect({ layer: makeRepoLayer() })
      .get("/per-route", { use: [withUser] }, () =>
        Effect.gen(function* () {
          const me = yield* CurrentUser
          return ok({ role: me.role })
        }),
      )
      .use(standalone)

    const r1 = await api.fetch(new Request("http://local/per-route"))
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ role: "admin" })

    const r2 = await api.fetch(new Request("http://local/standalone/1"))
    expect(r2.status).toBe(200)
    expect(await r2.json()).toEqual({ by: "u_9", user: { id: "1", name: "Ada" } })
  })

  test("plain Hyper middleware wrapping Effect routes receives real Response and honors .withLayer()", async () => {
    const addHeader =
      (hdr: string, val: string) =>
      async ({ next }: { next: () => Response | Promise<Response> | unknown }) => {
        const res = (await next()) as Response
        const cloned = new Response(res.body, res)
        cloned.headers.set(hdr, val)
        return cloned
      }

    const withUser = effectMiddleware<UserRepo, CurrentUser>(({ next }) =>
      Effect.gen(function* () {
        const repo = yield* UserRepo
        const ada = yield* repo.findById("1")
        return yield* next().pipe(
          Effect.provideService(CurrentUser, { id: ada.name, role: "owner" }),
        )
      }),
    )

    const standalone = effectRoute
      .get("/standalone-plain")
      .require<UserRepo>()
      .use(addHeader("x-route-plain", "1"))
      .handle(() => UserRepo.use((r) => r.findById("1").pipe(Effect.map(ok))))

    const sub = hyperEffect<UserRepo>().get("/item", () =>
      UserRepo.use((r) => r.findById("1").pipe(Effect.map(ok))),
    )

    const api = hyperEffect({ layer: makeRepoLayer({ "1": { id: "1", name: "LiveAda" } }) })
      .get("/mix", { use: [addHeader("x-mix-plain", "yes"), withUser] }, () =>
        CurrentUser.use((u) => Effect.succeed(ok({ name: u.id }))),
      )
      .use(standalone)
      .use(addHeader("x-app-plain", "wrapped"))
      .use("/sub", sub)

    const r1 = await api.fetch(new Request("http://local/mix"))
    expect(r1.status).toBe(200)
    expect(r1.headers.get("x-mix-plain")).toBe("yes")
    expect(await r1.json()).toEqual({ name: "LiveAda" })

    const r2 = await api.fetch(new Request("http://local/standalone-plain"))
    expect(r2.headers.get("x-route-plain")).toBe("1")
    expect((await r2.json()).name).toBe("LiveAda")

    const r3 = await api.fetch(new Request("http://local/sub/item"))
    expect(r3.headers.get("x-app-plain")).toBe("wrapped")
    expect((await r3.json()).name).toBe("LiveAda")

    const mocked = api.withLayer(makeRepoLayer({ "1": { id: "1", name: "MockAda" } }))
    expect((await (await mocked.fetch(new Request("http://local/mix"))).json()).name).toBe(
      "MockAda",
    )
    expect(
      (await (await mocked.fetch(new Request("http://local/standalone-plain"))).json()).name,
    ).toBe("MockAda")
    expect((await (await mocked.fetch(new Request("http://local/sub/item"))).json()).name).toBe(
      "MockAda",
    )
    await mocked.dispose?.()
    await mocked.dispose?.() // idempotent double dispose
  })

  test("abrupt req.signal abort on SSE stream finalizes fiber without reader.cancel()", async () => {
    let finalized = false
    const api = hyperEffect().get("/sse-abort", () =>
      effectSse(
        Stream.tick("10 millis").pipe(
          Stream.map(() => ({ event: "tick", data: "x" })),
          Stream.ensuring(
            Effect.sync(() => {
              finalized = true
            }),
          ),
        ),
      ),
    )

    const ac = new AbortController()
    const res = await api.fetch(new Request("http://local/sse-abort", { signal: ac.signal }))
    expect(res.status).toBe(200)
    await Bun.sleep(25)
    ac.abort()
    await Bun.sleep(30)
    expect(finalized).toBe(true)
  })

  test("function* handlers, effectProvide, scoped .use(mw), bottom-up .provide(), and sub-app .withLayer()", async () => {
    const withCaller = effectProvide(CurrentUser, function* ({ req }) {
      const repo = yield* UserRepo
      const id = req.headers.get("x-user-id")
      if (!id) return yield* new ForbiddenAction({ action: "read_me" })
      const user = yield* repo.findById(id)
      return { id: user.id, role: "member" }
    })

    // Modular sub-app with ZERO manual generic annotations
    const sub = hyperEffect()
      .get("/public/:id", function* ({ params }) {
        const repo = yield* UserRepo
        return ok(yield* repo.findById(params.id))
      })
      .use(withCaller)
      .get("/me", function* () {
        const caller = yield* CurrentUser
        return ok({ caller })
      })

    // Standalone sub-app tested directly via .withLayer()
    const subTest = sub.withLayer(makeRepoLayer({ "1": { id: "1", name: "StandaloneAda" } }))
    expect((await (await subTest.fetch(new Request("http://local/public/1"))).json()).name).toBe(
      "StandaloneAda",
    )
    expect((await subTest.fetch(new Request("http://local/me"))).status).toBe(403)
    const subMe = await subTest.fetch(
      new Request("http://local/me", { headers: { "x-user-id": "1" } }),
    )
    expect(subMe.status).toBe(200)
    expect(await subMe.json()).toEqual({ caller: { id: "1", role: "member" } })

    // Mounted on root app with auto-typed .catchTags() and .provide() at the bottom
    const api = hyperEffect()
      .get("/ping", function* () {
        const pong = yield* Effect.succeed(true)
        return ok({ pong })
      })
      .use("/v1", sub)
      .catchTags({
        UserNotFound: (e) => ({ status: 404, code: "not_found", message: `Missing ${e.id}` }),
      })
      .provide(makeRepoLayer({ "1": { id: "1", name: "Ada" } }))

    const built = api.build()
    // Sync generator fast path still completes without Promise allocation once warm
    const pingRes = built.fetch(new Request("http://local/ping"))
    expect(await (await pingRes).json()).toEqual({ pong: true })

    // Public route works without auth header, maps UserNotFound -> 404
    expect((await built.fetch(new Request("http://local/v1/public/1"))).status).toBe(200)
    const missing = await built.fetch(new Request("http://local/v1/public/999"))
    expect(missing.status).toBe(404)
    expect((await missing.json()).error.message).toBe("Missing 999")

    // Protected route registered after .use(withCaller) requires x-user-id
    expect((await built.fetch(new Request("http://local/v1/me"))).status).toBe(403)
    const okMe = await built.fetch(
      new Request("http://local/v1/me", { headers: { "x-user-id": "1" } }),
    )
    expect(okMe.status).toBe(200)
    expect(await okMe.json()).toEqual({ caller: { id: "1", role: "member" } })

    // Generator handlers also work in effectHandler, effectRoute, and effectMiddleware
    const plain = new Hyper()
      .get(
        "/eh/:id",
        effectHandler(
          function* ({ params }) {
            const repo = yield* UserRepo
            return ok(yield* repo.findById(params.id))
          },
          { layer: makeRepoLayer({ "7": { id: "7", name: "Grace" } }) },
        ),
      )
      .use(
        effectRoute
          .get("/er/:id")
          .provide(makeRepoLayer({ "8": { id: "8", name: "Linus" } }))
          .use(
            effectMiddleware(function* ({ next }) {
              return yield* next()
            }),
          )
          .handle(function* ({ params }) {
            const repo = yield* UserRepo
            return ok(yield* repo.findById(params.id))
          }),
      )

    expect((await (await plain.fetch(new Request("http://local/eh/7"))).json()).name).toBe("Grace")
    expect((await (await plain.fetch(new Request("http://local/er/8"))).json()).name).toBe("Linus")
  })

  test("effectProvide supports cookies/url, protects static routes registered after .use(), and auto-commits/rolls back scoped transactions", async () => {
    const events: string[] = []
    class DbTx extends Context.Service<DbTx, { readonly id: string }>()("test/DbTx") {}

    const withCookieAuth = effectProvide(CurrentUser, function* ({ cookies, url }) {
      const sid = cookies().get("sid")
      if (!sid) return yield* new ForbiddenAction({ action: url.pathname })
      return { id: sid, role: "member" }
    })

    const withDbTx = effectProvide(DbTx, function* () {
      return yield* Effect.acquireRelease(
        Effect.sync(() => {
          events.push("begin")
          return { id: "tx_1" }
        }),
        (_tx, exit) =>
          Effect.sync(() => {
            events.push(exit._tag === "Success" ? "commit" : "rollback")
          }),
      )
    })

    const api = hyperEffect({ scoped: true })
      // Registered BEFORE middleware — remains public zero-JS static route
      .get("/public-static", "public-ok")
      .use(withCookieAuth)
      // Registered AFTER middleware — MUST be protected!
      .get("/secret-static", "secret-ok")
      .use(withDbTx)
      .post("/tx-ok", function* () {
        const tx = yield* DbTx
        const user = yield* CurrentUser
        return ok({ tx: tx.id, user: user.id })
      })
      .post("/tx-fail", function* () {
        yield* DbTx
        return yield* new UserNotFound({ id: "missing" })
      })
      .catchTags({
        UserNotFound: (e) => ({ status: 404, code: "not_found", message: e.id }),
      })

    const built = api.build()
    expect(await (await built.fetch(new Request("http://local/public-static"))).text()).toBe(
      "public-ok",
    )
    expect((await built.fetch(new Request("http://local/secret-static"))).status).toBe(403)
    const authedStatic = await built.fetch(
      new Request("http://local/secret-static", { headers: { cookie: "sid=u_42" } }),
    )
    expect(authedStatic.status).toBe(200)
    expect(await authedStatic.text()).toBe("secret-ok")

    const txOk = await built.fetch(
      new Request("http://local/tx-ok", { method: "POST", headers: { cookie: "sid=u_42" } }),
    )
    expect(txOk.status).toBe(200)
    expect(await txOk.json()).toEqual({ tx: "tx_1", user: "u_42" })

    const txFail = await built.fetch(
      new Request("http://local/tx-fail", { method: "POST", headers: { cookie: "sid=u_42" } }),
    )
    expect(txFail.status).toBe(404)
    expect(events).toEqual(["begin", "commit", "begin", "rollback"])
  })

  test("parent .use(effectProvide) also protects static routes on mounted EffectHyper sub-apps", async () => {
    const withCookieAuth = effectProvide(CurrentUser, function* ({ cookies, url }) {
      const sid = cookies().get("sid")
      if (!sid) return yield* new ForbiddenAction({ action: url.pathname })
      return { id: sid, role: "member" }
    })

    const sub = hyperEffect().get("/ping", "sub-pong")
    const root = hyperEffect().use("/pub", sub).use(withCookieAuth).use("/priv", sub).build()

    expect(await (await root.fetch(new Request("http://local/pub/ping"))).text()).toBe("sub-pong")
    expect((await root.fetch(new Request("http://local/priv/ping"))).status).toBe(403)
    const authed = await root.fetch(
      new Request("http://local/priv/ping", { headers: { cookie: "sid=u_9" } }),
    )
    expect(authed.status).toBe(200)
    expect(await authed.text()).toBe("sub-pong")
  })

  test("handlers with rest or default params still receive context when provideRequestContext and trace are false (#49)", async () => {
    const wrap =
      <T extends (...args: never[]) => unknown>(fn: T) =>
      (...args: Parameters<T>): ReturnType<T> =>
        fn(...args) as ReturnType<T>

    const built = hyperEffect({ provideRequestContext: false, trace: false })
      .get(
        "/wrapped",
        wrap((c) => Effect.succeed({ path: new URL(c.req.url).pathname })),
      )
      .get("/default", (c = {} as never) =>
        Effect.succeed({
          path: (c as { req?: Request }).req
            ? new URL((c as { req: Request }).req.url).pathname
            : null,
        }),
      )
      .build()

    expect(await (await built.fetch(new Request("http://local/wrapped"))).json()).toEqual({
      path: "/wrapped",
    })
    expect(await (await built.fetch(new Request("http://local/default"))).json()).toEqual({
      path: "/default",
    })
  })
})

describe("@hyper/effect — security & audit regressions", () => {
  test("EffectHyper.use(effectRoute) and .router() enforce registered effectMiddleware and expose middlewareTags", async () => {
    const authGuard = tagMiddleware(
      effectMiddleware(function* ({ req, next }) {
        if (req.headers.get("authorization") !== "Bearer ok") {
          return yield* Effect.fail(httpError({ status: 401, message: "unauthorized" }))
        }
        return yield* next()
      }),
      "@hyper/effect:auth",
    )

    const modRoute = effectRoute.get("/mod").handle(() => Effect.succeed({ ok: "mod" }))
    const built = hyperEffect()
      .use(authGuard)
      .use(modRoute)
      .router({ admin: route.get("/admin").handle(() => ({ ok: "admin" })) })
      .build()

    expect((await built.fetch(new Request("http://local/mod"))).status).toBe(401)
    expect((await built.fetch(new Request("http://local/admin"))).status).toBe(401)

    const authed = await built.fetch(
      new Request("http://local/mod", { headers: { authorization: "Bearer ok" } }),
    )
    expect(authed.status).toBe(200)
    expect(await authed.json()).toEqual({ ok: "mod" })

    const modEntry = built.routeList.find((r) => r.path === "/mod")
    expect(modEntry?.middlewareTags).toContain("@hyper/effect:auth")
  })

  test("mixing plain Middleware and EffectMiddleware preserves exact registration order", async () => {
    const order: string[] = []
    const effectFirst = effectMiddleware(function* ({ next }) {
      order.push("effect:before")
      const res = yield* next()
      order.push("effect:after")
      return res
    })
    const plainSecond = async ({ next }: { next: () => Promise<unknown> | unknown }) => {
      order.push("plain:before")
      const res = await next()
      order.push("plain:after")
      return res
    }

    const built = hyperEffect()
      .use(effectFirst)
      .use(plainSecond)
      .get("/ordered", () => {
        order.push("handler")
        return Effect.succeed({ ok: true })
      })
      .build()

    const res = await built.fetch(new Request("http://local/ordered"))
    expect(res.status).toBe(200)
    expect(order).toEqual([
      "effect:before",
      "plain:before",
      "handler",
      "plain:after",
      "effect:after",
    ])
  })

  test("#mountEffectSubApp fails closed on root-only config and isolates sub-app error maps", async () => {
    const badSub = hyperEffect()
      .security({ headers: false })
      .get("/x", () => Effect.succeed("x"))
    expect(() => hyperEffect().use("/sub", badSub).build()).toThrow()

    class SubOnlyError extends Data.TaggedError("SubOnlyError")<{ readonly why: string }> {}
    const sub = hyperEffect({ errors: { SubOnlyError: 418 } }).get("/fail", () =>
      Effect.fail(new SubOnlyError({ why: "teapot" })),
    )
    const parent = hyperEffect()
      .use("/sub", sub)
      .get("/root-fail", () => Effect.fail(new SubOnlyError({ why: "unmapped" })))
      .build()

    expect((await parent.fetch(new Request("http://local/sub/fail"))).status).toBe(418)
    expect((await parent.fetch(new Request("http://local/root-fail"))).status).toBe(500)
  })

  test("effectSse strips CR/LF/NUL from id & event and splits data on bare CR", async () => {
    const built = hyperEffect()
      .get("/events", () =>
        effectSse(
          Stream.make({
            id: "1\r\nevent: forged",
            event: "msg\nfoo\0bar",
            data: "line1\rline2\r\nline3",
            retry: Number.NaN,
          }),
        ),
      )
      .build()

    const res = await built.fetch(new Request("http://local/events"))
    const body = await res.text()
    expect(body).not.toContain("\nevent: forged")
    expect(body).not.toContain("retry:")
    expect(body).toContain("id: 1event: forged\n")
    expect(body).toContain("event: msgfoobar\n")
    expect(body).toContain("data: line1\ndata: line2\ndata: line3\n")
  })

  test("TimeoutError returns static 504 message without leaking internal error details", async () => {
    const built = hyperEffect()
      .get("/timeout", () => Effect.fail(new Cause.TimeoutError("pg://db.internal:5432 timed out")))
      .build()

    const res = await built.fetch(new Request("http://local/timeout"))
    expect(res.status).toBe(504)
    const body = (await res.json()) as { error?: { message?: string } }
    expect(body.error?.message).toBe("Operation timed out.")
    expect(JSON.stringify(body)).not.toContain("db.internal")
  })

  test("effectRoute with .catchTag() still inherits the parent app Layer", async () => {
    class Greeting extends Context.Service<Greeting, { readonly text: string }>()("Greeting") {}
    class Boom extends Data.TaggedError("Boom")<{}> {}

    const r = effectRoute
      .get("/greet")
      .require<Greeting>()
      .catchTag("Boom", () => ok({ recovered: true }))
      .handle(function* ({ query }) {
        if ((query as { fail?: string }).fail === "1") return yield* Effect.fail(new Boom())
        const g = yield* Greeting
        return { text: g.text }
      })

    const built = hyperEffect().provideService(Greeting, { text: "hello" }).use(r).build()

    expect(await (await built.fetch(new Request("http://local/greet"))).json()).toEqual({
      text: "hello",
    })
    expect(await (await built.fetch(new Request("http://local/greet?fail=1"))).json()).toEqual({
      recovered: true,
    })
  })

  test("EffectHyper.fetch forwards server argument so clientIp() resolves peer IP", async () => {
    const server = hyperEffect().get("/ip", ({ req }) => Effect.succeed({ ip: clientIp(req) }))
    const req = new Request("http://local/ip")
    const fakeBunServer = {
      requestIP: (r: Request) =>
        r === req ? { address: "203.0.113.42", family: "IPv4", port: 12345 } : null,
    }
    const res = await server.fetch(req, fakeBunServer)
    expect(await res.json()).toEqual({ ip: "203.0.113.42" })
  })

  test("Hyper.use(effectPlugin()) preserves EffectHyper typing even after route registration", async () => {
    class PluginGreeting extends Context.Service<PluginGreeting, { readonly text: string }>()(
      "PluginGreeting",
    ) {}
    const app = new Hyper()
      .get("/health", "ok")
      .use(effectPlugin())
      .provideService(PluginGreeting, { text: "from-plugin" })
      .get("/greet", function* () {
        const g = yield* PluginGreeting
        return { text: g.text }
      })
    expect(await (await app.fetch(new Request("http://local/health"))).text()).toBe("ok")
    expect(await (await app.fetch(new Request("http://local/greet"))).json()).toEqual({
      text: "from-plugin",
    })
  })
})
