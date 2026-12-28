import { describe, expect, test } from "bun:test"
import {
  type AppContext,
  HYPER_PLUGIN_EXTEND,
  Hyper,
  type HyperContextExtension,
  type RouteMap,
  type StandardSchemaV1,
  created,
  group,
  hyper,
  notFound,
  ok,
  route,
} from "@hyper/core"
import { applyPathParams, createClient, routerToClient } from "../client.ts"
import { createRpcClient } from "../rpc.ts"
import { mutationOptions, queryOptions } from "../tanstack-query.ts"
import { fetchTransport } from "../transport.ts"
import type { Transport } from "../types.ts"

/** Minimal Standard Schema helper with distinct Input / Output types for type + runtime tests. */
function schema<I, O = I>(validate: (value: unknown) => O): StandardSchemaV1<I, O> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate(value) {
        try {
          return { value: validate(value) }
        } catch (err) {
          return { issues: [{ message: err instanceof Error ? err.message : String(err) }] }
        }
      },
    },
  }
}

const UsersQuery = schema<{ page?: number; search?: string }, { page: number; search?: string }>(
  (v) => {
    const obj = (v ?? {}) as Record<string, unknown>
    return {
      page: obj.page !== undefined ? Number(obj.page) : 1,
      ...(typeof obj.search === "string" && { search: obj.search }),
    }
  },
)

const CreateUserBody = schema<{ name: string; role?: "admin" | "member" }>((v) => {
  const obj = v as Record<string, unknown>
  if (!obj || typeof obj.name !== "string" || obj.name.length === 0) {
    throw new Error("name is required")
  }
  return {
    name: obj.name,
    role: obj.role === "admin" ? "admin" : "member",
  }
})

const RequiredQuery = schema<{ q: string }>((v) => {
  const obj = v as Record<string, unknown>
  if (!obj || typeof obj.q !== "string") throw new Error("q is required")
  return { q: obj.q }
})

const ApiKeyHeaders = schema<{ "x-api-key": string }>((v) => {
  const obj = v as Record<string, unknown>
  if (!obj || typeof obj["x-api-key"] !== "string") throw new Error("x-api-key required")
  return { "x-api-key": obj["x-api-key"] }
})

const RoleParams = schema<{ role: "admin" | "member" }>((v) => {
  const obj = v as Record<string, unknown>
  if (obj?.role !== "admin" && obj?.role !== "member") throw new Error("invalid role")
  return { role: obj.role }
})

const postsSub = hyper()
  .get("/", () => ({ items: [{ postId: "p1", title: "Hello" }] }))
  .get("/:postId", ({ params }) => ({ postId: params.postId, title: `Post ${params.postId}` }))
  .delete("/:postId", ({ params }) => ok({ deleted: params.postId }))

const typedStandaloneRoute = route
  .get("/standalone/:slug")
  .handle(({ params }) => ({ slug: params.slug, ok: true as const }))

const plainTree = {
  items: {
    get: route
      .get("/items/:id")
      .query(UsersQuery)
      .handle(({ params, query }) => ok({ id: params.id, page: query.page })),
    create: route
      .post("/items")
      .body(CreateUserBody)
      .handle(({ body }) => created({ created: body.name, role: body.role ?? "member" })),
    file: route.get("/assets/*").handle(({ params }) => ok({ file: params["*"] })),
  },
}

const authExt: HyperContextExtension<{ readonly auth: { readonly userId: string } }> =
  Object.assign(
    <C extends AppContext, R extends RouteMap = {}, P extends string = string>(
      a: Hyper<C, R, P>,
    ): Hyper<C & { readonly auth: { readonly userId: string } }, R, P> =>
      a.derive(() => ({ auth: { userId: "u_1" } })),
    { [HYPER_PLUGIN_EXTEND]: true as const },
  )

const serverApp = hyper()
  .decorate(() => ({ service: "hyper-rpc" as const }))
  .use(authExt)
  .get("/", () => ({ root: true as const }))
  .post("/", ({ body }) => ({ rootPosted: body }))
  .get("/health", "ok")
  .get("/post", () => ({ segment: "post" as const }))
  .get("/options", () => ({ segment: "options" as const }))
  .get("/search", { query: RequiredQuery }, ({ query }) => ({ term: query.q }))
  .get("/secret", { headers: ApiKeyHeaders }, ({ headers }) => ({ key: headers["x-api-key"] }))
  .get("/roles/:role", { params: RoleParams }, ({ params }) => ({ role: params.role }))
  .get("/users", { query: UsersQuery }, ({ query }) => ({
    users: [{ id: "1", name: "Ada" }],
    page: query.page,
    search: query.search ?? null,
  }))
  .post("/users", { body: CreateUserBody }, ({ body }) =>
    created({ id: "u_new", name: body.name, role: body.role ?? "member" }),
  )
  .get("/users/me", ({ ctx }) => ({ userId: ctx.auth.userId, service: ctx.service }))
  .get("/users/:id", ({ params }) => {
    if (params.id === "missing") return notFound({ code: "user_not_found", message: "No user" })
    return ok({ id: params.id, name: `User ${params.id}` })
  })
  .get("/users/:id/delete", ({ params }) => ({ confirmDelete: params.id }))
  .delete("/users/:id", ({ params }) => ({ removed: params.id }))
  .patch("/users/:id", { body: CreateUserBody }, ({ params, body }) => ({
    id: params.id,
    updatedName: body.name,
  }))
  .get("/pairs/:org/:repo", ({ params }) => ({ org: params.org, repo: params.repo }))
  .get(
    "/raw",
    () =>
      new Response(JSON.stringify({ raw: 1 }), { headers: { "content-type": "application/json" } }),
  )
  .post("/echo", ({ body }) => ({ received: body }))
  .get("/files/*", ({ params }) => ({ file: params["*"] }))
  .use("/users/:id/posts", postsSub)
  .use(typedStandaloneRoute)
  .router(plainTree)

type ServerApp = typeof serverApp

describe("createRpcClient", () => {
  test("round-trips root, static, verb-colliding segments, param, adjacent params, sub-app, and wildcard routes over live Bun.serve", async () => {
    const srv = serverApp.listen({ port: 0, hostname: "127.0.0.1" })
    const baseUrl = `http://127.0.0.1:${srv.server!.port}`
    try {
      const api = createRpcClient<ServerApp>(fetchTransport({ baseUrl }))

      // Root `/` (GET and POST) plus plain string shorthand
      const root = await api.get()
      const rootCheck: true = root.root
      expect(rootCheck).toBe(true)

      const rootPost = await api.post({ body: { hello: 1 } })
      expect(rootPost).toEqual({ rootPosted: { hello: 1 } })

      const health: string = await api.health.get()
      expect(health).toBe("ok")

      // Static segments named after HTTP verbs (`GET /post`, `GET /options`, `GET /users/:id/delete`)
      const postSeg = await api.post.get()
      expect(postSeg).toEqual({ segment: "post" })
      const optSeg = await api.options.get()
      expect(optSeg).toEqual({ segment: "options" })
      const confirmDel = await api.users({ id: "42" }).delete.get()
      expect(confirmDel).toEqual({ confirmDelete: "42" })
      const actualDel = await api.users({ id: "42" }).delete()
      expect(actualDel).toEqual({ removed: "42" })

      // Optional query vs required query & headers
      const listDefault = await api.users.get()
      expect(listDefault).toEqual({ users: [{ id: "1", name: "Ada" }], page: 1, search: null })

      const listPaged = await api.users.get({ query: { page: 3, search: "ada" } })
      expect(listPaged.page).toBe(3)
      expect(listPaged.search).toBe("ada")

      const search = await api.search.get({ query: { q: "hyper" } })
      expect(search.term).toBe("hyper")

      const secret = await api.secret.get({ headers: { "x-api-key": "k_123" } })
      expect(secret.key).toBe("k_123")

      // Narrowed enum param
      const role = await api.roles({ role: "admin" }).get()
      expect(role.role).toBe("admin")

      // Static child `/users/me` coexists with `/users` and `/users/:id`
      const me = await api.users.me.get()
      expect(me).toEqual({ userId: "u_1", service: "hyper-rpc" })

      // POST body inference & TypedResponse(201) unwrapping
      const made = await api.users.post({ body: { name: "Grace" } })
      expect(made).toEqual({ id: "u_new", name: "Grace", role: "member" })

      // Parameterized GET + PATCH + adjacent `:org/:repo`
      const u42 = await api.users({ id: "42" }).get()
      const uName: string = u42.name
      expect(uName).toBe("User 42")

      const patched = await api.users({ id: 42 }).patch({ body: { name: "Linus" } })
      expect(patched).toEqual({ id: "42", updatedName: "Linus" })

      const pair = await api.pairs({ org: "acme" })({ repo: "hyper" }).get()
      expect(pair).toEqual({ org: "acme", repo: "hyper" })

      // Raw Response allows explicit generic override `<T>`
      const raw = await api.raw.get<{ raw: number }>()
      expect(raw.raw).toBe(1)

      // Mounted sub-app under `/users/:id/posts`
      const posts = await api.users({ id: "42" }).posts.get()
      expect(posts.items[0]?.postId).toBe("p1")

      const post = await api.users({ id: "42" }).posts({ postId: "9" }).get()
      expect(post).toEqual({ postId: "9", title: "Post 9" })

      const deleted = await api.users({ id: "42" }).posts({ postId: "9" }).delete()
      expect(deleted).toEqual({ deleted: "9" })

      // Standalone TypedRoute mounted via `.use(route)` and `.router(tree)`
      const standalone = await api.standalone({ slug: "hello-world" }).get()
      expect(standalone).toEqual({ slug: "hello-world", ok: true })

      const item = await api.items({ id: "i1" }).get({ query: { page: 2 } })
      expect(item).toEqual({ id: "i1", page: 2 })

      // Wildcard route `/files/*`
      const file = await api.files({ "*": "docs/guide.pdf" }).get()
      expect(file).toEqual({ file: "docs/guide.pdf" })

      // Falsy bodies (`false`, `0`, `""`) are preserved cleanly
      expect(await api.echo.post({ body: false })).toEqual({ received: false })
      expect(await api.echo.post({ body: 0 })).toEqual({ received: 0 })
      expect(await api.echo.post({ body: "" })).toEqual({ received: "" })
    } finally {
      await srv.close(false)
    }
  })

  test("supports root dynamic param `/:slug` and empty `.router({})`", async () => {
    const slugApp = hyper()
      .router({})
      .get("/:slug", ({ params }) => ({ slug: params.slug }))
    const srv = slugApp.listen({ port: 0, hostname: "127.0.0.1" })
    const baseUrl = `http://127.0.0.1:${srv.server!.port}`
    try {
      const api = createRpcClient<typeof slugApp>(fetchTransport({ baseUrl }))
      expect(await api({ slug: "launch" }).get()).toEqual({ slug: "launch" })
    } finally {
      await srv.close(false)
    }
  })

  test("resultTypes: true returns discriminated Result union without throwing", async () => {
    const srv = serverApp.listen({ port: 0, hostname: "127.0.0.1" })
    const baseUrl = `http://127.0.0.1:${srv.server!.port}`
    try {
      const api = createRpcClient<ServerApp>(fetchTransport({ baseUrl }), { resultTypes: true })

      const found = await api.users({ id: "7" }).get()
      expect(found).toEqual({ ok: true, status: 200, data: { id: "7", name: "User 7" } })
      if (found.ok) {
        const name: string = found.data.name
        expect(name).toBe("User 7")
      }

      const missed = await api.users({ id: "missing" }).get()
      expect(missed.ok).toBe(false)
      if (!missed.ok) {
        expect(missed.status).toBe(404)
        expect(missed.error.status).toBe(404)
        expect(missed.error.code).toBe("user_not_found")
      }
    } finally {
      await srv.close(false)
    }
  })

  test("works directly with TanStack Query queryOptions and mutationOptions (including optional inputs)", async () => {
    const srv = serverApp.listen({ port: 0, hostname: "127.0.0.1" })
    const baseUrl = `http://127.0.0.1:${srv.server!.port}`
    try {
      const api = createRpcClient<ServerApp>(fetchTransport({ baseUrl }))

      const q1 = queryOptions(api.users({ id: "42" }).get)
      const q2 = queryOptions(api.users({ id: "99" }).get)
      expect(q1.queryKey).toEqual(["hyper", "GET", "/users/42", {}])
      expect(q2.queryKey).toEqual(["hyper", "GET", "/users/99", {}])

      const qPost = queryOptions(api.post.get)
      expect(qPost.queryKey).toEqual(["hyper", "GET", "/post", {}])
      expect(await qPost.queryFn()).toEqual({ segment: "post" })

      const data = await q1.queryFn()
      const id: string = data.id
      expect(id).toBe("42")

      const qSearch = queryOptions(api.search.get, { query: { q: "bun" } })
      expect(qSearch.queryKey).toEqual(["hyper", "GET", "/search", { query: { q: "bun" } }])
      expect(await qSearch.queryFn()).toEqual({ term: "bun" })

      const m = mutationOptions(api.users.post)
      const createdUser = await m.mutationFn({ body: { name: "Margaret" } })
      expect(createdUser.name).toBe("Margaret")

      // Optional-input mutation can be invoked with 0 arguments
      const delM = mutationOptions(api.users({ id: "42" }).delete)
      expect(await delM.mutationFn()).toEqual({ removed: "42" })
    } finally {
      await srv.close(false)
    }
  })

  test("Proxy safely handles then/catch/finally and Symbol traps", async () => {
    const api = createRpcClient<ServerApp>(fetchTransport({ baseUrl: "http://127.0.0.1:1" }))
    const getApi = async () => api
    const resolved = await getApi()
    expect(resolved).toBe(api)

    const inspectable = api as unknown as Record<PropertyKey, unknown>
    const leafInspectable = api.users.get as unknown as Record<PropertyKey, unknown>
    for (const key of ["then", "catch", "finally", "toJSON", Symbol("custom"), Symbol.iterator]) {
      expect(inspectable[key]).toBeUndefined()
      expect(leafInspectable[key]).toBeUndefined()
    }
    expect(Object.prototype.toString.call(api)).toBe("[object HyperRpcClient]")
    expect(Object.prototype.toString.call(api.users.get)).toBe("[object HyperRpcClient]")
  })

  test("blocks traversal, separators, encoded dots, NUL, inherited keys, and method/path hijacking", async () => {
    const seen: Array<{ method: string; url: string }> = []
    const spyTransport: Transport = {
      async request({ method, url }) {
        seen.push({ method, url })
        return { status: 200, data: { ok: true }, headers: new Headers() }
      },
    }
    const api = createRpcClient<ServerApp>(spyTransport)
    const raw = api as unknown as Record<string, unknown>
    const usersCaller = api.users as unknown as (arg: unknown) => unknown

    for (const bad of [
      "",
      ".",
      "..",
      "../admin",
      "a/b",
      "a\\b",
      "..\\admin",
      "%2e%2e",
      "%2f",
      "%5c",
      "ok\0bad",
      "%00",
    ]) {
      expect(() => api.users({ id: bad })).toThrow(/path param/)
      expect(() => applyPathParams("/users/:id", { id: bad })).toThrow(/path param/)
      expect(() => raw[bad]).toThrow(/path segment/)
    }

    for (const badWildcard of [
      "",
      "/etc/passwd",
      "../etc/passwd",
      "docs/../secret",
      "docs\\..\\secret",
      "..\\admin",
      "a/./b",
      "a//b",
      "docs/%2e%2e/secret",
      "docs/a\0b",
    ]) {
      expect(() => api.files({ "*": badWildcard })).toThrow(/wildcard/)
      expect(() => applyPathParams("/files/*", { "*": badWildcard })).toThrow(/wildcard/)
    }

    // Prototype-inherited keys on param object are rejected (0 own keys)
    const inherited = Object.create({ id: "42" }) as Record<string, string>
    expect(() => usersCaller(inherited)).toThrow(/exactly 1 parameter key/)
    expect(() => usersCaller({})).toThrow(/exactly 1 parameter key/)
    expect(() => usersCaller({ a: "1", b: "2" })).toThrow(/exactly 1 parameter key/)
    expect(() => usersCaller("42")).toThrow(/expects an object/)

    // Input cannot hijack method or path on createRpcClient or routerToClient
    await (api.health.get as unknown as (arg: unknown) => Promise<unknown>)({
      method: "DELETE",
      path: "/admin",
    })
    const treeApi = routerToClient(plainTree, spyTransport)
    await (treeApi.items.get as unknown as (arg: unknown) => Promise<unknown>)({
      params: { id: "1" },
      method: "DELETE",
      path: "/admin",
    })
    expect(seen).toEqual([
      { method: "GET", url: "/health" },
      { method: "GET", url: "/items/1" },
    ])

    // createClient / executeClientCall still throws when params is omitted on :param template
    const client = createClient(spyTransport)
    await expect(client.call({ method: "GET", path: "/users/:id" })).rejects.toThrow(
      /missing path param :id/,
    )
    await expect(client.call({ method: "GET", path: "/files/*" })).rejects.toThrow(
      /missing path param \*/,
    )
  })

  test("prefixed Hyper instance and new Hyper() preserve exact prefix semantics", async () => {
    const prefixed = hyper({ prefix: "/v1" }).get("/ping", () => ({ v: 1 as const }))
    const raw = new Hyper().get("/hello/:name", ({ params }) => ({ hi: params.name }))
    const srv1 = prefixed.listen({ port: 0, hostname: "127.0.0.1" })
    const srv2 = raw.listen({ port: 0, hostname: "127.0.0.1" })
    try {
      const api1 = createRpcClient<typeof prefixed>(
        fetchTransport({ baseUrl: `http://127.0.0.1:${srv1.server!.port}` }),
      )
      const res1 = await api1.v1.ping.get()
      const v: 1 = res1.v
      expect(v).toBe(1)

      const api2 = createRpcClient<typeof raw>(
        fetchTransport({ baseUrl: `http://127.0.0.1:${srv2.server!.port}` }),
      )
      expect(await api2.hello({ name: "world" }).get()).toEqual({ hi: "world" })
      expect(Hyper.name).toBe("Hyper")
      expect(raw.constructor.name).toBe("Hyper")
    } finally {
      await srv1.close(false)
      await srv2.close(false)
    }
  })

  test("verb-named segments with dynamic params work without firing unintended HTTP requests", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = []
    const recordingTransport: Transport = {
      async request(req) {
        calls.push({ method: req.method, url: req.url, body: req.body })
        return {
          status: 200,
          headers: new Headers(),
          data: { method: req.method, url: req.url, body: req.body },
        }
      },
    }

    const _verbParamApp = hyper()
      .post("/", { body: CreateUserBody }, ({ body }) => ({ rootPost: body.name }))
      .get("/post/:id", ({ params }) => ({ postId: params.id }))
      .get("/post/:id/method", ({ params }) => ({ methodAfterParam: params.id }))
      .get("/options/:key", ({ params }) => ({ key: params.key }))
      .get("/users/:id/post/:postId", ({ params }) => ({ id: params.id, postId: params.postId }))
      .get("/users/method", () => ({ ok: true }))
      .get("/post/*", ({ params }) => ({ rest: params["*"] }))

    const api = createRpcClient<typeof _verbParamApp>(recordingTransport)

    // Param call under verb-named segment MUST NOT send POST /
    await api.post({ id: "42" }).get()
    expect(calls).toEqual([{ method: "GET", url: "/post/42", body: undefined }])

    await api.post({ id: "42" }).method.get()
    await api.options({ key: "theme" }).get()
    await api.users({ id: "u1" }).post({ postId: "p9" }).get()
    await api.users.method.get()
    await api.post({ "*": "a/b.txt" }).get()
    await api.post({ body: { name: "Ada" } })

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET /post/42",
      "GET /post/42/method",
      "GET /options/theme",
      "GET /users/u1/post/p9",
      "GET /users/method",
      "GET /post/a/b.txt",
      "POST /",
    ])
  })

  test("applyPathParams handles literal asterisks in named params in a single pass and blocks mixed %2f%ZZ", () => {
    expect(applyPathParams("/users/:id", { id: "a*b" })).toBe("/users/a*b")
    expect(applyPathParams("/users/:id/files/*", { id: "a*b", "*": "x/y" })).toBe(
      "/users/a*b/files/x/y",
    )
    expect(() => applyPathParams("/users/:id", { id: "%2f%ZZ" })).toThrow(/invalid path segment/)
    expect(() => applyPathParams("/users/:id", { id: "%5c%ZZ" })).toThrow(/invalid path segment/)
    expect(() => applyPathParams("/users/:id", { id: "%00%ZZ" })).toThrow(/invalid path segment/)
  })

  test("compile-time checks cover negative inputs, duplicate routes, dynamic paths/prefixes, and trailing slashes", () => {
    const api = createRpcClient<ServerApp>(fetchTransport({ baseUrl: "http://127.0.0.1:1" }))

    const dynPath: string = "/dynamic"
    const midStrPath = `/users/${"x" as string}/posts` as `/users/${string}/posts`
    const midNumPath = `/v${1 as number}/users` as `/v${number}/users`
    const bigPath = `/items/${1n as bigint}` as `/items/${bigint}`
    const midPrefix = `/api/${"x" as string}/v1` as `/api/${string}/v1`
    const dynPrefix: string = "/dyn"
    const dynOpts = { prefix: "/v1" } // prefix widens to `string`

    const _edgeApp = hyper({ prefix: "/v1" })
      .get("/dup", () => ({ v: 1 as const }))
      .get("/dup", () => ({ v: 2 as const }))
      .get(dynPath, () => ({ ok: true }))
      .get(midStrPath, () => ({ ok: true }))
      .get(midNumPath, () => ({ ok: true }))
      .get(bigPath, () => ({ ok: true }))
      .get("/trailing/", () => ({ trailing: true }))
      .use(dynPrefix, postsSub)
      .use(midPrefix, postsSub)

    const edgeApi = createRpcClient<typeof _edgeApp>(
      fetchTransport({ baseUrl: "http://127.0.0.1:1" }),
    )
    const _dynPrefixApp = new Hyper(dynOpts).get("/ping", () => ({ pong: true }))
    const dynPrefixApi = createRpcClient<typeof _dynPrefixApp>(
      fetchTransport({ baseUrl: "http://127.0.0.1:1" }),
    )

    // Duplicate routes across .use(sub), .use(route), .use([routes]), .router() never collapse to `never`
    const _dupSub = hyper()
      .get("/dup", () => ({ v: 1 as const }))
      .use(hyper().get("/dup", () => ({ v: 2 as const })))
    const _dupRoute = hyper()
      .get("/dup", () => ({ v: 1 as const }))
      .use(route.get("/dup").handle(() => ({ v: 2 as const })))
    const _dupArr = hyper().use([
      route.get("/dup").handle(() => ({ v: 1 as const })),
      route.get("/dup").handle(() => ({ v: 2 as const })),
    ] as const)
    const _dupRouter = hyper()
      .get("/dup", () => ({ v: 1 as const }))
      .router({ dup: route.get("/dup").handle(() => ({ v: 2 as const })) })
    const _dupSingleRouter = hyper().router({
      a: route.get("/same").handle(() => ({ v: 1 as const })),
      b: route.get("/same").handle(() => ({ v: 2 as const })),
      nested: {
        deep: route.get("/same").handle(() => ({ v: 3 as const })),
      },
    })
    const unionQueryA = schema<{ cursor: string }>((v) => v as { cursor: string })
    const unionQueryB = schema<{ page: number }>((v) => v as { page: number })
    const unionQueryCombined = schema<{ cursor: string } | { page: number }>(
      (v) => v as { cursor: string } | { page: number },
    )
    const _unionQueryApp = hyper()
      .get("/paged", { query: unionQueryCombined }, ({ query }) => ({ query }))
      .router({
        q1: route
          .get("/dup-q")
          .query(unionQueryA)
          .handle(({ query }) => ({ cursor: query.cursor })),
        q2: route
          .get("/dup-q")
          .query(unionQueryB)
          .handle(({ query }) => ({ page: query.page })),
      })
    const unionQueryApi = createRpcClient<typeof _unionQueryApp>(
      fetchTransport({ baseUrl: "http://127.0.0.1:1" }),
    )
    const nonTupleRoutes = [
      route.get("/arr").handle(() => ({ v: 1 as const })),
      route.get("/arr").handle(() => ({ v: 2 as const })),
    ]
    const _dupNonTupleArr = hyper().use(nonTupleRoutes)
    const _dupPrefixedSub = hyper()
      .use(
        "/api",
        hyper().get("/dup", () => ({ v: 1 as const })),
      )
      .use(
        "/api",
        hyper().get("/dup", () => ({ v: 2 as const })),
      )

    const dupSubApi = createRpcClient<typeof _dupSub>(
      fetchTransport({ baseUrl: "http://127.0.0.1:1" }),
    )
    const dupRouteApi = createRpcClient<typeof _dupRoute>(
      fetchTransport({ baseUrl: "http://127.0.0.1:1" }),
    )
    const dupArrApi = createRpcClient<typeof _dupArr>(
      fetchTransport({ baseUrl: "http://127.0.0.1:1" }),
    )
    const dupRouterApi = createRpcClient<typeof _dupRouter>(
      fetchTransport({ baseUrl: "http://127.0.0.1:1" }),
    )
    const dupSingleRouterApi = createRpcClient<typeof _dupSingleRouter>(
      fetchTransport({ baseUrl: "http://127.0.0.1:1" }),
    )
    const dupNonTupleArrApi = createRpcClient<typeof _dupNonTupleArr>(
      fetchTransport({ baseUrl: "http://127.0.0.1:1" }),
    )
    const dupPrefixedSubApi = createRpcClient<typeof _dupPrefixedSub>(
      fetchTransport({ baseUrl: "http://127.0.0.1:1" }),
    )

    // Unrepresentable verb-reserved child segments (/post/method, /post/path, /post/:body) are omitted
    const _reservedApp = hyper()
      .get("/post/method", () => ({ m: 1 }))
      .get("/post/path", () => ({ p: 1 }))
      .get("/post/:body", ({ params }) => ({ b: params.body }))
      .get("/users/then", () => ({ t: 1 }))
    const reservedApi = createRpcClient<typeof _reservedApp>(
      fetchTransport({ baseUrl: "http://127.0.0.1:1" }),
    )

    // Compile-time only — never executed.
    const _typeChecks = async () => {
      // Duplicate routes preserve return types without collapsing to `never`
      const dup: { v: 2 } = await edgeApi.v1.dup.get()
      const d1: { v: 2 } = await dupSubApi.dup.get()
      const d2: { v: 2 } = await dupRouteApi.dup.get()
      const d3: { v: 2 } = await dupArrApi.dup.get()
      const d4: { v: 2 } = await dupRouterApi.dup.get()
      const d5: { v: 1 } | { v: 2 } | { v: 3 } = await dupSingleRouterApi.same.get()
      const d5NotNever: 1 | 2 | 3 = d5.v
      const d6: { v: 1 } | { v: 2 } = await dupNonTupleArrApi.arr.get()
      const d6NotNever: 1 | 2 = d6.v
      const d7: { v: 2 } = await dupPrefixedSubApi.api.dup.get()
      // Disjoint-key union query schemas stay required and preserve both branches
      const u1 = await unionQueryApi.paged.get({ query: { cursor: "abc" } })
      const u2 = await unionQueryApi.paged.get({ query: { page: 2 } })
      const u3 = await unionQueryApi["dup-q"].get({ query: { cursor: "abc" } })
      const u4 = await unionQueryApi["dup-q"].get({ query: { page: 2 } })
      void dup
      void d1
      void d2
      void d3
      void d4
      void d5NotNever
      void d6NotNever
      void d7
      void u1
      void u2
      void u3
      void u4

      // @ts-expect-error disjoint union query schema is still required
      void unionQueryApi.paged.get()
      // @ts-expect-error disjoint union query across duplicate router routes is still required
      void unionQueryApi["dup-q"].get()

      // @ts-expect-error dynamic path must NOT leak wide string keys into RpcClient
      void edgeApi.v1.anythingNonExistent
      // @ts-expect-error mid-string template hole must NOT leak into RpcClient
      void edgeApi.v1.users
      // @ts-expect-error mid-string number template hole must NOT leak into RpcClient
      void edgeApi.v1.v2
      // @ts-expect-error bigint template hole must NOT leak into RpcClient
      void edgeApi.v1.items
      // @ts-expect-error mid-string mount prefix hole must NOT leak into RpcClient
      void edgeApi.v1.api
      // @ts-expect-error non-root trailing-slash route must NOT produce 404-prone method
      void edgeApi.v1.trailing
      // @ts-expect-error non-literal constructor prefix must NOT record unprefixed /ping
      void dynPrefixApi.ping
      // @ts-expect-error /post/method collides with verb .method and must be omitted
      void reservedApi.post
      // @ts-expect-error /users/then collides with Promise .then and must be omitted
      void reservedApi.users

      // @ts-expect-error required query `q` must be provided
      void api.search.get()
      // @ts-expect-error required body must be provided
      void api.users.post()
      // @ts-expect-error wrong body field type
      void api.users.post({ body: { name: 123 } })
      // @ts-expect-error required header `x-api-key` must be provided
      void api.secret.get()
      // @ts-expect-error narrowed enum param rejects invalid literal
      void api.roles({ role: "superadmin" }).get()
      // @ts-expect-error nonexistent route segment
      void api.doesNotExist.get()
      // @ts-expect-error GET route has no .post()
      void api.health.post()
      // @ts-expect-error required query enforced by TanStack Query helper too
      void queryOptions(api.search.get)
    }
    expect(typeof _typeChecks).toBe("function")
  })
})

describe("routerToClient typed inference", () => {
  test("infers TypedRoute params, wildcard *, query, body, output, resultTypes, and TanStack Query types", async () => {
    const srv = hyper().router(plainTree).listen({ port: 0, hostname: "127.0.0.1" })
    const baseUrl = `http://127.0.0.1:${srv.server!.port}`
    try {
      const api = routerToClient(plainTree, fetchTransport({ baseUrl }))
      const got = await api.items.get({ params: { id: "x1" }, query: { page: 4 } })
      const page: number = got.page
      expect(got).toEqual({ id: "x1", page: 4 })
      expect(page).toBe(4)

      const made = await api.items.create({ body: { name: "Widget" } })
      expect(made).toEqual({ created: "Widget", role: "member" })

      const fileRes = await api.items.file({ params: { "*": "docs/readme.md" } })
      expect(fileRes).toEqual({ file: "docs/readme.md" })

      const q = queryOptions(api.items.get, { params: { id: "x2" } })
      expect((await q.queryFn()).id).toBe("x2")

      const resultApi = routerToClient(plainTree, fetchTransport({ baseUrl }), {
        resultTypes: true,
      })
      const okRes = await resultApi.items.get({ params: { id: "x3" } })
      expect(okRes).toEqual({ ok: true, status: 200, data: { id: "x3", page: 1 } })

      const _typeChecks = () => {
        // @ts-expect-error params.id is required
        void api.items.get()
        // @ts-expect-error wildcard * param is required
        void api.items.file()
        // @ts-expect-error body is required
        void api.items.create()
        // @ts-expect-error body.name must be string
        void api.items.create({ body: { name: 42 } })
      }
      expect(typeof _typeChecks).toBe("function")
    } finally {
      await srv.close(false)
    }
  })

  test("preserves guarded & derived GroupBuilder routes (including callback guard + prefix) in createRpcClient", async () => {
    const apiKeyHeaders = schema<{ "x-api-key": string }>((raw) => {
      const rec = raw as Record<string, unknown>
      if (typeof rec?.["x-api-key"] !== "string" || rec["x-api-key"].length === 0) {
        throw new Error("missing x-api-key")
      }
      return { "x-api-key": rec["x-api-key"] }
    })

    const g = group("/v1")
      .guard({ headers: apiKeyHeaders }, (authed) =>
        authed
          .derive(({ headers }) => ({ key: headers["x-api-key"] }))
          .get("/me", ({ ctx }) => ({ key: ctx.key })),
      )
      .guard({ headers: apiKeyHeaders }, (authed) =>
        authed.prefix("/admin").get("/stats", () => ({ secret: 42 })),
      )

    const srv = hyper().use(g)
    const live = srv.listen({ port: 0, hostname: "127.0.0.1", banner: false })
    const baseUrl = `http://127.0.0.1:${live.server!.port}`
    try {
      const api = createRpcClient<typeof srv>(fetchTransport({ baseUrl }))
      const me = await api.v1.me.get({ headers: { "x-api-key": "k1" } })
      expect(me).toEqual({ key: "k1" })

      const stats = await api.v1.admin.stats.get({ headers: { "x-api-key": "k2" } })
      expect(stats).toEqual({ secret: 42 })

      const _typeChecks = () => {
        // @ts-expect-error guarded route requires x-api-key header
        void api.v1.me.get()
        // @ts-expect-error callback-guarded prefixed route also requires x-api-key header
        void api.v1.admin.stats.get()
      }
      expect(typeof _typeChecks).toBe("function")
    } finally {
      await live.close(false)
    }
  })

  test("cross-pillar: createRpcClient & routerToClient support File/FormData/URLSearchParams bodies and preserve narrowed guard params", async () => {
    const apiKeyHeaders = schema<{ "x-api-key": string }>((raw) => {
      const rec = raw as Record<string, unknown>
      if (typeof rec?.["x-api-key"] !== "string" || rec["x-api-key"].length === 0) {
        throw new Error("missing x-api-key")
      }
      return { "x-api-key": rec["x-api-key"] }
    })
    const uploadSchema = schema<{ avatar: File; title: string }>((raw) => {
      const rec = raw as Record<string, unknown>
      if (!(rec?.avatar instanceof File) || typeof rec?.title !== "string") {
        throw new Error("expected File avatar and string title")
      }
      return { avatar: rec.avatar, title: rec.title }
    })
    const formSchema = schema<{ tag: string[] }>((raw) => {
      const rec = raw as Record<string, unknown>
      if (!Array.isArray(rec?.tag)) throw new Error("expected tag[]")
      return { tag: rec.tag as string[] }
    })
    const enumOrgParams = schema<{ orgId: "acme" | "beta" }>((raw) => {
      const rec = raw as Record<string, unknown>
      if (rec?.orgId !== "acme" && rec?.orgId !== "beta") throw new Error("invalid orgId")
      return { orgId: rec.orgId }
    })

    const g = group("/v1")
      .guard({ headers: apiKeyHeaders })
      .post("/upload", { body: uploadSchema }, async ({ body }) => ({
        title: body.title,
        text: await body.avatar.text(),
      }))
      .post("/form", { body: formSchema }, ({ body }) => ({ tags: body.tag }))

    const orgs = group("/orgs/:orgId")
      .guard({ params: enumOrgParams })
      .get("/info", ({ params }) => ({ org: params.orgId }))
      .guard({ params: enumOrgParams }, (authed) =>
        authed.prefix("/projects").get("/:projectId", ({ params }) => ({
          org: params.orgId,
          project: params.projectId,
        })),
      )

    const srv = hyper().use(g).use(orgs)
    const live = srv.listen({ port: 0, hostname: "127.0.0.1", banner: false })
    const baseUrl = `http://127.0.0.1:${live.server!.port}`

    try {
      const api = createRpcClient<typeof srv>(fetchTransport({ baseUrl }))

      // 1. Plain object with File auto-encodes as multipart/form-data
      const objRes = await api.v1.upload.post({
        headers: { "x-api-key": "k" },
        body: { avatar: new File(["hello"], "a.txt"), title: "pic" },
      })
      expect(objRes).toEqual({ title: "pic", text: "hello" })

      // 2. Explicit FormData also type-checks and round-trips
      const fd = new FormData()
      fd.set("title", "fd-pic")
      fd.set("avatar", new File(["world"], "b.txt"))
      const fdRes = await api.v1.upload.post({
        headers: { "x-api-key": "k" },
        body: fd,
      })
      expect(fdRes).toEqual({ title: "fd-pic", text: "world" })

      // 3. Explicit URLSearchParams type-checks and round-trips
      const urlRes = await api.v1.form.post({
        headers: { "x-api-key": "k" },
        body: new URLSearchParams("tag=a&tag=b"),
      })
      expect(urlRes).toEqual({ tags: ["a", "b"] })

      // 4. Narrowed guard params work on both sibling and callback-prefixed routes
      expect(await api.orgs({ orgId: "acme" }).info.get()).toEqual({ org: "acme" })
      expect(await api.orgs({ orgId: "beta" }).projects({ projectId: "p1" }).get()).toEqual({
        org: "beta",
        project: "p1",
      })

      const _typeChecks = () => {
        // @ts-expect-error URLSearchParams cannot satisfy a File upload schema
        void api.v1.upload.post({ headers: { "x-api-key": "k" }, body: new URLSearchParams() })
        // @ts-expect-error narrowed guard param rejects invalid orgId on callback-prefixed route
        void api.orgs({ orgId: "invalid" }).projects({ projectId: "1" }).get()
        // @ts-expect-error sibling route under /orgs/:orgId stays narrowed too
        void api.orgs({ orgId: "invalid" }).info.get()
      }
      expect(typeof _typeChecks).toBe("function")
    } finally {
      await live.close(false)
    }
  })
})
