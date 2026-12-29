import { describe, expect, test } from "bun:test"
import { Hyper, conflict, created, notFound, ok, sseJson } from "@hyper/core"
import {
  QueryClient,
  QueryClientProvider,
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import { expectTypeOf } from "expect-type"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { z } from "zod"
import { type InferQueryData, type InferQueryError, createHyperQuery } from "../index.ts"
import { createHyperQueryContext } from "../react.ts"

function makeTestApp() {
  const todos = [
    { id: "t1", title: "Ship Hyper", done: false },
    { id: "t2", title: "Write docs", done: true },
  ]

  return new Hyper()
    .get("/health", () => ok({ ok: true as const }))
    .get("/api/todos", () => ok(todos.map((t) => ({ ...t }))))
    .post("/api/todos", { body: z.object({ title: z.string().min(1) }) }, ({ body }) => {
      const next = { id: `t${todos.length + 1}`, title: body.title, done: false }
      todos.push(next)
      return created(next)
    })
    .patch(
      "/api/todos/:id",
      {
        body: z.object({ done: z.boolean() }),
        throws: { 404: z.object({ code: z.literal("TODO_NOT_FOUND"), id: z.string() }) },
      },
      ({ params, body }) => {
        const item = todos.find((t) => t.id === params.id)
        if (!item) return notFound({ code: "TODO_NOT_FOUND" as const, id: params.id })
        item.done = body.done
        return ok({ ...item })
      },
    )
    .delete("/api/todos/:id", ({ params }) => {
      const idx = todos.findIndex((t) => t.id === params.id)
      if (idx >= 0) todos.splice(idx, 1)
      return ok({ deleted: params.id })
    })
    .get(
      "/api/users",
      { query: z.object({ role: z.string().optional(), cursor: z.string().optional() }) },
      ({ query }) => {
        if (query.cursor === "p2") {
          return ok({
            items: [{ id: "u2", name: "Grace" }],
            nextCursor: undefined as string | undefined,
          })
        }
        return ok({
          items: [{ id: "u1", name: query.role ? `Ada (${query.role})` : "Ada" }],
          nextCursor: "p2" as string | undefined,
        })
      },
    )
    .get(
      "/api/users/:id",
      { throws: { 404: z.object({ code: z.literal("USER_NOT_FOUND"), id: z.string() }) } },
      ({ params, req }) => {
        if (params.id === "missing") {
          return notFound({ code: "USER_NOT_FOUND" as const, id: params.id })
        }
        return ok({
          id: params.id,
          name: "Ada",
          authSeen: req.headers.get("authorization") ?? "",
        })
      },
    )
    .post(
      "/api/users",
      {
        body: z.object({ email: z.string() }),
        throws: { 409: z.object({ code: z.literal("EMAIL_TAKEN"), email: z.string() }) },
      },
      ({ body }) => {
        if (body.email === "taken@example.com") {
          return conflict({ code: "EMAIL_TAKEN" as const, email: body.email })
        }
        return created({ id: "u9", email: body.email })
      },
    )
    .get("/api/events", () =>
      sseJson(
        (async function* () {
          yield { event: "tick", data: { n: 1 } }
          yield { event: "tick", data: { n: 2 } }
          yield { event: "tick", data: { n: 3 } }
        })(),
      ),
    )
}

type TestApp = ReturnType<typeof makeTestApp>

function makeHyperFor(app: TestApp, opts?: { headers?: () => Record<string, string> }) {
  let seenSignal: AbortSignal | undefined
  const hyper = createHyperQuery<TestApp>({
    baseUrl: "http://hyper.local",
    ...(opts?.headers && { headers: opts.headers }),
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init)
      seenSignal = req.signal
      return Promise.resolve(app.fetch(req))
    },
  })
  return { hyper, getSeenSignal: () => seenSignal }
}

describe("@hyper/tanstack-query — createHyperQuery", () => {
  test("infers DataTag types, single-object options, skipToken, and .throws() error unions", () => {
    const app = makeTestApp()
    const { hyper } = makeHyperFor(app)
    const qc = new QueryClient()

    // Zero-arg query & single merged options object (zero `undefined` placeholder!)
    const todosOpts = hyper.query("/api/todos")
    expect([...todosOpts.queryKey]).toEqual(["hyper", "GET", "/api/todos"])
    expectTypeOf<InferQueryData<typeof todosOpts>>().toEqualTypeOf<
      { id: string; title: string; done: boolean }[]
    >()

    const userOpts = hyper.query("/api/users/:id", {
      params: { id: "u1" },
      staleTime: 5_000,
    })
    expect(userOpts.staleTime).toBe(5_000)
    expectTypeOf<InferQueryData<typeof userOpts>>().toEqualTypeOf<{
      id: string
      name: string
      authSeen: string
    }>()
    type UserErr = InferQueryError<typeof userOpts>
    expectTypeOf<Extract<UserErr, { code: "USER_NOT_FOUND" }>>().toEqualTypeOf<{
      code: "USER_NOT_FOUND"
      id: string
    }>()

    // Conditional query with TanStack's native skipToken
    const skippedOpts = hyper.query("/api/users/:id", skipToken)
    expect(skippedOpts.queryFn).toBe(skipToken)

    // Real TanStack Query DataTag: getQueryData infers exact data type
    const cachedTodos = qc.getQueryData(hyper.queryKey("/api/todos"))
    expectTypeOf(cachedTodos).toEqualTypeOf<
      { id: string; title: string; done: boolean }[] | undefined
    >()

    // Plain `{ ok: true }` health route is preserved untouched
    const healthOpts = hyper.query("/health")
    expect([...healthOpts.queryKey]).toEqual(["hyper", "GET", "/health"])
    expectTypeOf<InferQueryData<typeof healthOpts>>().toEqualTypeOf<{ ok: true }>()

    // Mutation with `.throws()` discriminated error union
    const createUserMut = hyper.mutation("POST", "/api/users")
    expect(typeof createUserMut.mutationFn).toBe("function")
    type CreateErr = InferQueryError<typeof createUserMut>
    expectTypeOf<Extract<CreateErr, { code: "EMAIL_TAKEN" }>>().toEqualTypeOf<{
      code: "EMAIL_TAKEN"
      email: string
    }>()
  })

  test("executes query, infiniteQuery, stream, and mutation with declarative invalidate through QueryClient", async () => {
    const app = makeTestApp()
    const { hyper, getSeenSignal } = makeHyperFor(app, {
      headers: () => ({ authorization: "Bearer secret-token" }),
    })
    const qc = new QueryClient()

    // 1. query + AbortSignal + header forwarding (and headers NEVER leak into queryKey!)
    const userOpts = hyper.query("/api/users/:id", {
      params: { id: "u1" },
      headers: { "x-trace": "t1" },
    })
    expect(JSON.stringify(userOpts.queryKey)).not.toContain("secret-token")
    expect(JSON.stringify(userOpts.queryKey)).not.toContain("x-trace")

    const user = await qc.fetchQuery(userOpts)
    expect(user).toEqual({ id: "u1", name: "Ada", authSeen: "Bearer secret-token" })
    expect(getSeenSignal()).toBeInstanceOf(AbortSignal)

    // 2. `.throws()` 404 throws an Error instance carrying structured fields
    let caught: unknown
    try {
      await qc.fetchQuery(hyper.query("/api/users/:id", { params: { id: "missing" } }))
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught).toMatchObject({
      status: 404,
      code: "USER_NOT_FOUND",
      id: "missing",
    })

    // 3. infiniteQuery across 2 pages
    const inf = await qc.fetchInfiniteQuery({
      ...hyper.infiniteQuery("/api/users", {
        input: (cursor) => ({ query: { cursor } }),
        initialPageParam: undefined as string | undefined,
        getNextPageParam: (last) => last.nextCursor,
      }),
      pages: 2,
    })
    expect(inf.pages).toHaveLength(2)
    expect(inf.pages[0]?.items[0]?.name).toBe("Ada")
    expect(inf.pages[1]?.items[0]?.name).toBe("Grace")

    // 4. stream (`experimental_streamedQuery`) bounded by maxChunks: 2
    const events = await qc.fetchQuery(hyper.stream("/api/events", { maxChunks: 2 }))
    expect(events).toHaveLength(2)
    expect(events.map((e) => e.data)).toEqual([{ n: 2 }, { n: 3 }])

    // 5. mutation with dynamic `:id` + declarative `invalidate` + user `onSuccess`
    await qc.fetchQuery(hyper.query("/api/todos"))
    expect(qc.getQueryState(hyper.queryKey("/api/todos"))?.isInvalidated).toBe(false)

    let customSuccessData: unknown
    const toggleOpts = hyper.mutation("PATCH", "/api/todos/:id", {
      invalidate: (_data, { params }) => [
        "/api/todos",
        hyper.queryKey("/api/users/:id", { params: { id: String(params.id) } }),
      ],
      onSuccess: (data) => {
        customSuccessData = data
      },
    })
    const mutation = qc.getMutationCache().build(qc, toggleOpts)
    const updated = await mutation.execute({ params: { id: "t1" }, body: { done: true } })
    expect(updated).toEqual({ id: "t1", title: "Ship Hyper", done: true })
    expect(customSuccessData).toEqual(updated)
    expect(qc.getQueryState(hyper.queryKey("/api/todos"))?.isInvalidated).toBe(true)

    // 6. plain `{ ok: true }` health payload works cleanly
    expect(await qc.fetchQuery(hyper.query("/health"))).toEqual({ ok: true })

    // 7. single custom queryKey tuple invalidation does not split tuple elements
    qc.setQueryData(["custom-key", 42], { ok: true })
    const customMut = qc.getMutationCache().build(
      qc,
      hyper.mutation("DELETE", "/api/todos/:id", {
        invalidate: ["custom-key", 42],
      }),
    )
    await customMut.execute({ params: { id: "t2" } })
    expect(qc.getQueryState(["custom-key", 42])?.isInvalidated).toBe(true)
  })

  test("queryFilter produces matching QueryFilters for prefix and exact invalidation", async () => {
    const app = makeTestApp()
    const { hyper } = makeHyperFor(app)
    const qc = new QueryClient()

    await qc.fetchQuery(hyper.query("/api/users", { query: { role: "admin" } }))
    await qc.fetchQuery(hyper.query("/api/users", { query: { role: "member" } }))

    await qc.invalidateQueries(hyper.queryFilter("/api/users", { query: { role: "admin" } }))
    expect(
      qc.getQueryState(hyper.queryKey("/api/users", { query: { role: "admin" } }))?.isInvalidated,
    ).toBe(true)
    expect(
      qc.getQueryState(hyper.queryKey("/api/users", { query: { role: "member" } }))?.isInvalidated,
    ).toBe(false)

    await qc.invalidateQueries(hyper.queryFilter("/api/users"))
    expect(
      qc.getQueryState(hyper.queryKey("/api/users", { query: { role: "member" } }))?.isInvalidated,
    ).toBe(true)
  })
})

describe("@hyper/tanstack-query/react — <HyperQueryProvider> & useHyper", () => {
  test("auto-provides QueryClient, reuses ancestor QueryClientProvider, and exposes useHyper/useHyperClient", () => {
    const { HyperQueryProvider, useHyper, useHyperClient } = createHyperQueryContext<TestApp>()
    const app = makeTestApp()

    let observedClient: QueryClient | undefined
    function Probe() {
      const hyper = useHyper()
      const rpc = useHyperClient()
      observedClient = useQueryClient()
      const todos = useQuery(hyper.query("/api/todos", { enabled: false }))
      const del = useMutation(hyper.mutation("DELETE", "/api/todos/:id"))
      return createElement(
        "div",
        null,
        `${todos.status}:${typeof del.mutate}:${typeof rpc.health.get}`,
      )
    }

    // 1. Auto-creates a QueryClient when none is mounted above
    const htmlAuto = renderToStaticMarkup(
      createElement(HyperQueryProvider, {
        baseUrl: "http://hyper.local",
        fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
        children: createElement(Probe),
      }),
    )
    expect(htmlAuto).toBe("<div>pending:function:function</div>")
    expect(observedClient).toBeInstanceOf(QueryClient)

    // 2. Reuses ancestor QueryClientProvider instead of creating a duplicate isolated cache
    const parentQc = new QueryClient()
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: parentQc },
        createElement(HyperQueryProvider, {
          baseUrl: "http://hyper.local",
          children: createElement(Probe),
        }),
      ),
    )
    expect(observedClient).toBe(parentQc)

    // 3. Explicit queryClient prop overrides
    const explicitQc = new QueryClient()
    renderToStaticMarkup(
      createElement(HyperQueryProvider, {
        queryClient: explicitQc,
        children: createElement(Probe),
      }),
    )
    expect(observedClient).toBe(explicitQc)

    // 4. Throws clear diagnostic if used outside <HyperQueryProvider>
    expect(() => renderToStaticMarkup(createElement(Probe))).toThrow(/HyperQueryProvider/)
  })
})
