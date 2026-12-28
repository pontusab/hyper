import { describe, expect, test } from "bun:test"
import { app, Hyper, route, tagMiddleware, validateResponses, type HyperPlugin } from "../index.ts"
import { analyzeAppFindings, inspectPerformance } from "../tooling/inspect.ts"

const mockSchema = {
  "~standard": {
    version: 1 as const,
    vendor: "test",
    validate(value: unknown) {
      return { value }
    },
  },
}

describe("@hyper/core/inspect", () => {
  test("classifies all 7 Bun.serve compilation tiers accurately and matches app.routes parity", () => {
    const pureApp = new Hyper()
      .get("/static", "ok")
      .use(route.get("/static-json").staticJson({ version: 1 }))
      .get("/direct-pure/:id", ({ params }) => ({ id: params.id }))
      .post("/post-pure", ({ body }) => ({ ok: true, body }))
      .get("/direct-ctx", (c) => ({ path: c.pathname }))
      .post("/post-ctx", (c) => ({ ok: true, path: c.pathname }))
      .use(
        route
          .get("/lifecycle")
          .query(mockSchema)
          .handle(() => ({ ok: true })),
      )
      .get("/non-native/:name.json", ({ params }) => ({ name: params.name }))

    const profile = inspectPerformance(pureApp)
    const byPath = new Map(profile.routes.map((r) => [`${r.method} ${r.path}`, r]))

    expect(byPath.get("GET /static")?.tier).toBe("native-static")
    expect(byPath.get("GET /static-json")?.tier).toBe("native-static")
    expect(byPath.get("GET /direct-pure/:id")?.tier).toBe("native-direct-pure")
    expect(byPath.get("POST /post-pure")?.tier).toBe("native-json-post-pure")
    expect(byPath.get("GET /direct-ctx")?.tier).toBe("native-direct-ctx")
    expect(byPath.get("POST /post-ctx")?.tier).toBe("native-json-post")
    expect(byPath.get("GET /lifecycle")?.tier).toBe("native-lifecycle")
    expect(byPath.get("GET /non-native/:name.json")?.tier).toBe("fetch-fallback")
    expect(byPath.get("GET /non-native/:name.json")?.blockers[0]).toContain("mixed intra-segment")

    // Parity against actual buildBunRoutes(): native routes appear in `app.routes`,
    // while `fetch-fallback` routes do not.
    const nativeRoutes = pureApp.routes as Record<string, Record<string, unknown>>
    expect(nativeRoutes["/static"]?.GET).toBeInstanceOf(Response)
    expect(nativeRoutes["/static-json"]?.GET).toBeInstanceOf(Response)
    expect(nativeRoutes["/direct-pure/:id"]).toBeDefined()
    expect(nativeRoutes["/post-pure"]).toBeDefined()
    expect(nativeRoutes["/direct-ctx"]).toBeDefined()
    expect(nativeRoutes["/post-ctx"]).toBeDefined()
    expect(nativeRoutes["/lifecycle"]).toBeDefined()
    expect(nativeRoutes["/non-native/:name.json"]).toBeUndefined()
  })

  test("distinguishes actionable preRoute cliffs from intentional cors/static/proxy plugins", () => {
    const customPreRoute: HyperPlugin = {
      name: "custom-guard",
      request: {
        preRoute() {
          return undefined
        },
      },
    }
    const corsLikePlugin: HyperPlugin = {
      name: "@hyper/cors",
      request: {
        preRoute() {
          return undefined
        },
      },
    }

    const withCorsOnly = app({
      plugins: [corsLikePlugin],
      routes: [route.get("/ping").handle(() => "pong")],
    })
    const corsProfile = inspectPerformance(withCorsOnly)
    expect(corsProfile.appFlags.preRoutePlugins).toContain("@hyper/cors")
    expect(corsProfile.routes[0]?.tier).toBe("fetch-fallback")
    // Intentional cors plugin must NOT trigger perf-pre-route-cliff nagging
    const corsFindings = analyzeAppFindings(corsProfile)
    expect(corsFindings.some((f) => f.id === "perf-pre-route-cliff")).toBe(false)

    const withCustom = app({
      plugins: [customPreRoute],
      routes: [route.get("/ping").handle(() => "pong")],
    })
    const customProfile = inspectPerformance(withCustom)
    const customFindings = analyzeAppFindings(customProfile)
    const cliff = customFindings.find((f) => f.id === "perf-pre-route-cliff")
    expect(cliff).toBeDefined()
    expect(cliff?.impact).toBe("high")
  })

  test("supports ignorePlugins for dev-mcp production simulation and excludeInternal", () => {
    const devMcpSim: HyperPlugin = {
      name: "@hyper/dev-mcp",
      request: {
        before() {},
      },
    }

    const a = app({
      plugins: [devMcpSim],
      routes: [
        route.get("/ping").staticJson({ ok: true }),
        route.get("/users/:id").handle(({ params }) => ({ id: params.id })),
        route
          .get("/.hyper/mcp")
          .meta({ internal: true })
          .handle(() => "mcp"),
      ],
    })

    // Default inspection sees @hyper/dev-mcp hooks and emits perf-dev-mcp-enabled
    const raw = inspectPerformance(a)
    expect(raw.routes.find((r) => r.path === "/ping")?.tier).toBe("native-lifecycle")
    expect(raw.routes.some((r) => r.path === "/.hyper/mcp")).toBe(true)
    expect(analyzeAppFindings(raw).some((f) => f.id === "perf-dev-mcp-enabled")).toBe(true)

    // With ignorePlugins + excludeInternal, simulates production tiers cleanly
    const prodSim = inspectPerformance(a, {
      ignorePlugins: ["@hyper/dev-mcp"],
      excludeInternal: true,
    })
    expect(prodSim.routes.some((r) => r.path === "/.hyper/mcp")).toBe(false)
    expect(prodSim.routes.find((r) => r.path === "/ping")?.tier).toBe("native-static")
    expect(prodSim.routes.find((r) => r.path === "/users/:id")?.tier).toBe("native-direct-pure")
    expect(analyzeAppFindings(prodSim).some((f) => f.id === "perf-dev-mcp-enabled")).toBe(false)
  })

  test("detects shadowed param paths when wildcard/mixed route shadows a :param route", () => {
    const a = new Hyper()
      .get("/files/:id", ({ params }) => ({ id: params.id }))
      .get("/files/:name.json", ({ params }) => ({ name: params.name }))

    const profile = inspectPerformance(a)
    const idRoute = profile.routes.find((r) => r.path === "/files/:id")
    expect(idRoute?.tier).toBe("fetch-fallback")
    expect(idRoute?.blockers.some((r) => r.includes("shadowed"))).toBe(true)

    const findings = analyzeAppFindings(profile)
    expect(
      findings.some((f) => f.id === "perf-shadowed-param" && f.route === "GET /files/:id"),
    ).toBe(true)
  })

  test("reachability-guards perf-handler-shape and checks async-no-await & static candidates", () => {
    // 1) Pure app: `c => ({ id: c.params.id })` IS reachable to native-direct-pure -> emit perf-handler-shape
    const reachableApp = new Hyper()
      .get("/reachable/:id", (c) => ({ id: c.params.id }))
      .get("/const-json", () => ({ status: "ok", service: "api" }))
      .get("/async-sync", async () => ({ ok: true }))
      .get("/unused-query", ({ query: _q }) => ({ ok: true }))

    const reachableFindings = analyzeAppFindings(inspectPerformance(reachableApp))
    expect(
      reachableFindings.some(
        (f) => f.id === "perf-handler-shape" && f.route === "GET /reachable/:id",
      ),
    ).toBe(true)
    expect(
      reachableFindings.some(
        (f) => f.id === "perf-static-route-candidate" && f.route === "GET /const-json",
      ),
    ).toBe(true)
    expect(
      reachableFindings.some(
        (f) => f.id === "perf-async-no-await" && f.route === "GET /async-sync",
      ),
    ).toBe(true)
    expect(
      reachableFindings.some(
        (f) => f.id === "perf-unused-query-destructure" && f.route === "GET /unused-query",
      ),
    ).toBe(true)

    // 2) Handler using `c.ctx` cannot become pure -> must NOT emit perf-handler-shape
    const ctxApp = new Hyper()
      .decorate("version", "1.0.0")
      .get("/uses-ctx", (c) => ({ version: c.ctx.version }))
    const ctxFindings = analyzeAppFindings(inspectPerformance(ctxApp))
    expect(ctxFindings.some((f) => f.id === "perf-handler-shape")).toBe(false)

    // 3) App with global middleware: routes are locked to native-lifecycle -> must NOT emit perf-handler-shape
    const mwApp = new Hyper()
      .use(tagMiddleware(async (_c, next) => next(), "@hyper/log"))
      .get("/blocked", (c) => ({ path: c.pathname }))
    const mwFindings = analyzeAppFindings(inspectPerformance(mwApp))
    expect(mwFindings.some((f) => f.id === "perf-handler-shape")).toBe(false)
  })

  test("flags global derive, response validation in prod, health wrapped in rate-limit, and middleware order", () => {
    const rateLimitMw = tagMiddleware(async (_c, next) => next(), "@hyper/rate-limit")
    const compressMw = tagMiddleware(async (_c, next) => next(), "@hyper/compress")
    const authMw = tagMiddleware(async (_c, next) => next(), "@hyper/auth")

    const a = new Hyper()
      .use(validateResponses())
      .use({
        name: "setup-test",
        derive() {
          return { db: { ok: true } }
        },
      })
      .use(rateLimitMw)
      .use(compressMw)
      .use(authMw)
      .get("/health", () => ({ ok: true }))
      .get("/items", () => ({ items: [] }))

    const profile = inspectPerformance(a)
    const findings = analyzeAppFindings(profile)

    expect(findings.some((f) => f.id === "perf-global-derive")).toBe(true)
    expect(findings.some((f) => f.id === "perf-response-validation-prod")).toBe(true)
    expect(
      findings.some((f) => f.id === "perf-middleware-on-health" && f.route === "GET /health"),
    ).toBe(true)
    expect(findings.some((f) => f.id === "perf-middleware-order")).toBe(true)
  })
})
