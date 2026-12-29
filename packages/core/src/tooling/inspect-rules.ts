/**
 * Canonical app- and route-level performance rules for `@hyper/core/inspect`.
 *
 * Shared by `@usehyper/cli` (`hyper optimize`) and `@hyper/dev-mcp` (`analyze_performance`)
 * so both surfaces emit identical, security-safe optimization hints and guardrails.
 */

import { AUTH_MIDDLEWARE_TAGS } from "../runtime/middleware.ts"
import { isBunNativePath } from "../runtime/router.ts"
import type { AppPerfFinding, AppPerfProfile, RoutePerfTier } from "./inspect.ts"

/**
 * Plugins whose `preRoute` hooks are intentional transport choices with no drop-in
 * faster equivalent. Surfaced in Runtime Profile, never flagged as red errors.
 */
export const INTENTIONAL_PRE_ROUTE_PLUGINS: ReadonlySet<string> = new Set([
  "@hyper/cors",
  "@hyper/static",
  "@hyper/proxy",
])

/**
 * App-wide plugins representing intentional transport, security, or observability choices.
 */
export const INTENTIONAL_APP_PLUGINS: ReadonlySet<string> = new Set([
  "@hyper/cors",
  "@hyper/log",
  "@hyper/evlog",
  "@hyper/otel",
  "@hyper/static",
  "@hyper/proxy",
  "@hyper/health",
  "@hyper/sentry",
  "@hyper/csp",
])

/** Security guardrails attached to every optimization report (CLI + MCP). */
export const PERF_SECURITY_GUARDRAILS: readonly string[] = Object.freeze([
  "Never disable `security.rejectProtoKeys`, `security.bodyLimitBytes`, or `security.maxJsonDepth` to chase micro-benchmark speed.",
  "Never remove auth, CSRF (`csrfGuard()`), or rate-limiting (`authRateLimit()`) middleware from protected or mutating routes.",
  'Prefer `safety: "safe"` wins first; review `safety: "tradeoff"` notes (caching, response validation, proxy headers) before applying.',
])

const HEALTH_PATH_RE = /^\/(?:health|healthz|livez|readyz|ping|status)(?:\/|$)/i

const EXPENSIVE_AFTER_CHEAP_GUARDS: ReadonlyArray<{
  readonly expensive: string
  readonly guards: readonly string[]
}> = [
  {
    expensive: "@hyper/compress",
    guards: ["@hyper/ip-filter", "@hyper/rate-limit", ...AUTH_MIDDLEWARE_TAGS, "@hyper/session"],
  },
  {
    expensive: "@hyper/etag",
    guards: ["@hyper/ip-filter", "@hyper/rate-limit", ...AUTH_MIDDLEWARE_TAGS],
  },
]

/**
 * Generate canonical, security-safe optimization findings from an `AppPerfProfile`.
 */
export function analyzeAppFindings(profile: AppPerfProfile): readonly AppPerfFinding[] {
  const out: AppPerfFinding[] = []
  const { appFlags, routes } = profile

  // 1. `@hyper/dev-mcp` active request hooks
  const hasDevMcp =
    appFlags.preRoutePlugins.includes("@hyper/dev-mcp") ||
    appFlags.lifecyclePlugins.includes("@hyper/dev-mcp")
  if (hasDevMcp) {
    out.push({
      id: "perf-dev-mcp-enabled",
      impact: "high",
      safety: "safe",
      scope: "app",
      title: "`@hyper/dev-mcp` has active request hooks",
      currentTier: appFlags.preRoutePlugins.includes("@hyper/dev-mcp")
        ? "fetch-fallback"
        : "native-lifecycle",
      targetTier: "native-direct-pure",
      estimatedGain: "Restores Bun.serve native routing + eliminates per-request body cloning",
      why: "When enabled, `devMcp()` installs `preRoute`, `before`, `after`, and `onError` hooks and clones request bodies into memory, disabling `Bun.serve({ routes })` across the whole app.",
      fix: 'Ensure `devMcp()` is gated on `process.env.NODE_ENV !== "production"` (its default) instead of passing `enabled: true`.',
      before: "app.use(devMcp({ enabled: true }))",
      after: 'app.use(devMcp({ enabled: process.env.NODE_ENV !== "production" }))',
      verify: "NODE_ENV=production hyper optimize --json",
      docsUrl: "https://hyperjs.ai/docs/packages/dev-mcp",
    })
  }

  // 1b. Actionable `preRoute` cliffs (never nag on intentional cors/static/proxy plugins).
  if (appFlags.preRoutePlugins.length > 0) {
    const actionablePreRoute = appFlags.preRoutePlugins.filter(
      (name) => name !== "@hyper/dev-mcp" && !INTENTIONAL_PRE_ROUTE_PLUGINS.has(name),
    )
    const intentionalPreRoute = appFlags.preRoutePlugins.filter((name) =>
      INTENTIONAL_PRE_ROUTE_PLUGINS.has(name),
    )

    if (actionablePreRoute.length > 0 && intentionalPreRoute.length === 0) {
      const hasIpFilter = actionablePreRoute.includes("@hyper/ip-filter")
      const hasHealthOnly =
        actionablePreRoute.length === 1 && actionablePreRoute[0] === "@hyper/health"
      out.push({
        id: "perf-pre-route-cliff",
        impact: hasHealthOnly ? "medium" : "high",
        safety: "architecture",
        scope: "app",
        title: `App-wide \`preRoute\` plugin(s) disable Bun native routes (${actionablePreRoute.join(", ")})`,
        currentTier: "fetch-fallback",
        targetTier: "native-direct-pure",
        estimatedGain: "Up to 2x–3x raw routing throughput by restoring Bun.serve({ routes })",
        why: "`buildBunRoutes()` returns `{}` whenever any plugin registers `request.preRoute`, routing 100% of requests through the JS Trie `fetch()` fallback.",
        fix: hasIpFilter
          ? "Use route/group-scoped `ipFilter()` middleware instead of the app-wide `ipFilterPlugin()` if only specific prefixes need IP filtering."
          : hasHealthOnly
            ? 'If probes do not need pre-route bypass, mount static routes (`.get("/livez", "ok")`) instead of `health()` so the rest of the app compiles into `Bun.serve({ routes })`.'
            : "Move path-specific `preRoute` checks into scoped middleware or explicit routes so `Bun.serve({ routes })` stays active.",
        ...(hasIpFilter
          ? {
              before: "app.use(ipFilterPlugin({ allow: ['10.0.0.0/8'] }))",
              after: "app.use('/admin', new Hyper().use(ipFilter({ allow: ['10.0.0.0/8'] })))",
            }
          : hasHealthOnly
            ? {
                before: "app.use(health())",
                after: 'app.get("/livez", "ok").get("/readyz", () => ({ ok: true }))',
              }
            : {}),
        verify: "hyper optimize --json",
        docsUrl: "https://hyperjs.ai/docs/benchmarks",
      })
    }
  }

  // 2. Shadowed `:param` routes kicked out of `Bun.serve({ routes })`
  for (const [paramPath, culprit] of Object.entries(appFlags.shadowedBy)) {
    const affected = routes.filter((r) => r.path === paramPath).map((r) => `${r.method} ${r.path}`)
    out.push({
      id: "perf-shadowed-param",
      impact: "high",
      safety: "safe",
      scope: "route",
      title: `\`${paramPath}\` is shadowed out of Bun native routes by \`${culprit}\``,
      route: affected[0] ?? paramPath,
      ...(affected.length > 1 && { routes: affected }),
      currentTier: "fetch-fallback",
      targetTier: "native-direct-pure",
      estimatedGain: "Moves `:param` route from JS Trie back onto native Bun.serve dispatch",
      why: `Because \`${culprit}\` is a non-native wildcard or mixed-segment pattern that can match the same prefix, \`shadowedPaths()\` keeps \`${paramPath}\` on \`app.fetch()\` to preserve route precedence.`,
      fix: `Move \`${culprit}\` under a distinct literal prefix (e.g. \`/exports/...\` or \`/static/...\`) so \`${paramPath}\` compiles into \`Bun.serve({ routes })\`.`,
      before: `app.get("${culprit}", ...).get("${paramPath}", ...)`,
      after: `app.get("/files${culprit}", ...).get("${paramPath}", ...)`,
      verify: "hyper optimize --json",
    })
  }

  // 3. Non-native path patterns (only when native routing is otherwise active)
  if (appFlags.preRoutePlugins.length === 0) {
    const nonNativeRoutes = routes.filter((r) => !isBunNativePath(r.path))
    if (nonNativeRoutes.length > 0) {
      const labels = nonNativeRoutes.map((r) => `${r.method} ${r.path}`)
      out.push({
        id: "perf-non-native-path",
        impact: "low",
        safety: "tradeoff",
        scope: "route",
        title: `${nonNativeRoutes.length} route(s) use wildcard or mixed-segment patterns (\`fetch-fallback\`)`,
        route: labels[0]!,
        ...(labels.length > 1 && { routes: labels }),
        currentTier: "fetch-fallback",
        targetTier: "native-direct-ctx",
        estimatedGain: "Compiles route directly into Bun's native Zig router",
        why: "Bun's native `routes` map only accepts literal segments and pure `:param` segments; `*` wildcards and mixed segments like `/export-:id.csv` fall back to Hyper's JS Trie.",
        fix: "Where URL contracts allow, prefer pure `:param` segments (e.g. `/exports/:id` with `?format=csv` or `Accept` header) on hot endpoints.",
        verify: "hyper optimize --json",
      })
    }
  }

  // 4. App-wide `derive()` vs `decorate()` or group-scoped `.derive()`
  if (appFlags.derivePlugins.length > 0) {
    const hasPublicRoutes = routes.some(
      (r) => HEALTH_PATH_RE.test(r.path) || r.kind === "static" || r.middlewareTags.length === 0,
    )
    out.push({
      id: "perf-global-derive",
      impact: appFlags.lifecyclePlugins.length === 0 ? "high" : "medium",
      safety: "architecture",
      scope: "app",
      title: `App-wide \`derive()\` runs and clones context on every request (${appFlags.derivePlugins.length} plugin${appFlags.derivePlugins.length === 1 ? "" : "s"})`,
      ...(appFlags.preRoutePlugins.length === 0 && {
        currentTier: "native-lifecycle" as RoutePerfTier,
        targetTier: "native-direct-ctx" as RoutePerfTier,
      }),
      estimatedGain:
        "Eliminates per-request `{ ...staticCtx }` clone and unlocks fast dispatch on unrelated routes",
      why: "Root `.derive()` allocates a shallow copy of `staticCtx` on every request and disables `fastEligible` + `native-static` for every route in the app.",
      fix: hasPublicRoutes
        ? "Move boot-time singletons (DB pools, clients, config) to `.decorate()`, and move request-specific derivation onto the `group()` or sub-app that actually reads it."
        : "Use `.decorate()` for boot-time singletons (0 ns/req) and reserve `.derive()` strictly for per-request values.",
      before: "new Hyper().derive(({ req }) => ({ db: createDb(), user: parseUser(req) }))",
      after:
        'new Hyper()\n  .decorate(() => ({ db: createDb() }))\n  .use("/api", group().derive(({ req }) => ({ user: parseUser(req) })))',
      verify: "hyper optimize --json",
      docsUrl: "https://hyperjs.ai/docs/context",
    })
  }

  // 5. Global `validateResponses()` in production
  if (appFlags.hasValidateResponses) {
    out.push({
      id: "perf-response-validation-prod",
      impact: "medium",
      safety: "tradeoff",
      scope: "app",
      title: "`validateResponses()` clones, re-parses, and re-serializes JSON responses",
      estimatedGain:
        "Eliminates double JSON parse + stringify on every route declaring `responses`",
      why: "`validateResponses()` wraps handlers in an `async` wrapper that runs `await res.clone().json()`, validates against Standard Schema, and re-stringifies the body.",
      fix: "Keep `validateResponses()` enabled in dev/test, or scope it only to routes where runtime output stripping is required for PII safety.",
      before: "app.use(validateResponses())",
      after: 'if (process.env.NODE_ENV !== "production") app.use(validateResponses())',
      verify: "NODE_ENV=production hyper optimize --json",
      securityNote:
        "If you rely on response schemas to strip sensitive DB columns (e.g. `passwordHash`), keep explicit DTO projection in handlers before removing `validateResponses()`.",
    })
  }

  // 6. Per-route rules
  for (const r of routes) {
    const label = `${r.method} ${r.path}`

    // 6a. Middleware wrapping health / probe routes
    if (HEALTH_PATH_RE.test(r.path) && r.middlewareTags.length > 0) {
      out.push({
        id: "perf-middleware-on-health",
        impact: "medium",
        safety: "safe",
        scope: "route",
        title: `Health route \`${label}\` is wrapped in ${r.middlewareTags.length} middleware (${r.middlewareTags.join(", ")})`,
        route: label,
        currentTier: r.tier,
        ...(appFlags.nativeStaticEligible && { targetTier: "native-static" as RoutePerfTier }),
        estimatedGain:
          "Avoids rate-limit/auth/session store lookups on every liveness/readiness probe",
        why: "Wrapping probe routes in middleware strips `staticResponse` and forces every orchestrator health check through middleware allocation and store checks.",
        fix: `Register \`${label}\` before \`.use(...)\` or outside the guarded sub-app so probes stay lightweight.`,
        before: `new Hyper().use(rateLimit(...)).get("${r.path}", () => ok({ ok: true }))`,
        after: `new Hyper().get("${r.path}", "ok").use(rateLimit(...))`,
        verify: "hyper optimize --json",
      })
    }

    // 6b. Constant literal handler that can be a static route or pre-serialized Response
    if (r.signals.returnsConstantLiteral && r.kind === "fn" && r.middlewareTags.length === 0) {
      const isStr = r.signals.constantLiteralKind === "string"
      out.push({
        id: "perf-static-route-candidate",
        impact: appFlags.nativeStaticEligible ? "medium" : "low",
        safety: "safe",
        scope: "route",
        title: `\`${label}\` returns a constant ${isStr ? "string" : "JSON literal"} on every request`,
        route: label,
        currentTier: r.tier,
        ...(appFlags.nativeStaticEligible && { targetTier: "native-static" as RoutePerfTier }),
        estimatedGain: appFlags.nativeStaticEligible
          ? "Upgrades to Tier 0 `native-static` (0 JS calls, prebaked Bun.serve Response)"
          : "Eliminates per-request object allocation and `JSON.stringify()`",
        why: "A handler returning a constant literal re-allocates and re-serializes the exact same payload on every request.",
        fix: isStr
          ? `Pass the string directly (\`.${r.method.toLowerCase()}("${r.path}", "ok")\`) so Hyper pre-bakes a static \`Response\`.`
          : `Use \`route.${r.method.toLowerCase()}("${r.path}").staticJson(...)\` so Hyper pre-serializes the JSON once and serves it natively on \`Bun.serve({ routes })\`.`,
        before: isStr
          ? `.${r.method.toLowerCase()}("${r.path}", () => "ok")`
          : `.${r.method.toLowerCase()}("${r.path}", () => ok({ ok: true }))`,
        after: isStr
          ? `.${r.method.toLowerCase()}("${r.path}", "ok")`
          : `app.use(route.${r.method.toLowerCase()}("${r.path}").staticJson({ ok: true }))`,
        verify: "hyper optimize --json",
      })
    }

    // 6c. `async` handler with no `await`
    if (r.signals.isAsync && !r.signals.hasAwait && r.middlewareTags.length === 0) {
      out.push({
        id: "perf-async-no-await",
        impact: "medium",
        safety: "safe",
        scope: "route",
        title: `\`${label}\` is marked \`async\` without using \`await\``,
        route: label,
        currentTier: r.tier,
        targetTier: r.tier,
        estimatedGain: "Eliminates 1 Promise + microtask tick + `settle()` wrapper per request",
        why: "Hyper's dispatch pipeline is sync-first: returning a value synchronously avoids Promise allocation and microtask scheduling completely.",
        fix: "Remove the `async` keyword from the handler.",
        before: `.${r.method.toLowerCase()}("${r.path}", async ({ params }) => ok({ id: params.id }))`,
        after: `.${r.method.toLowerCase()}("${r.path}", ({ params }) => ok({ id: params.id }))`,
        verify: `hyper bench --path ${r.path.replace(/:[A-Za-z_]\w*/g, "1")} --method ${r.method} --json`,
      })
    }

    // 6d. Reachability-guarded pure handler shape optimization
    const pureDirectReachable =
      r.tier === "native-direct-ctx" && !appFlags.checkUrl && !r.hasRouteHeaders
    const purePostReachable =
      r.tier === "native-json-post" && !appFlags.checkUrl && r.timeoutMs === 0 && !r.hasRouteHeaders
    if ((pureDirectReachable || purePostReachable) && r.signals.canBecomePureShape) {
      const target: RoutePerfTier = pureDirectReachable
        ? "native-direct-pure"
        : "native-json-post-pure"
      const suggested = r.signals.suggestedPureParams ?? "{ params }"
      out.push({
        id: "perf-handler-shape",
        impact: "medium",
        safety: "safe",
        scope: "route",
        title: `\`${label}\` can skip \`RequestContext\` allocation with flat arrow destructuring`,
        route: label,
        currentTier: r.tier,
        targetTier: target,
        estimatedGain: `Upgrades ${r.tier} -> ${target} (0 RequestContext allocations/req)`,
        why: "`classifyHandler()` only skips `RequestContext` allocation for flat arrow destructuring of pure keys (`params`, `query`, `body`, `req`) — nested destructuring, `(c) => c.params`, defaults, and `function` expressions fall back to full context allocation.",
        fix: `Use a flat arrow parameter list (${suggested}) => ... without nested destructuring or defaults.`,
        before:
          r.signals.pureReason === "nested-destructure"
            ? `.${r.method.toLowerCase()}("${r.path}", ({ params: { id } }) => ok({ id }))`
            : r.signals.pureReason === "function-expr"
              ? `.${r.method.toLowerCase()}("${r.path}", function (${suggested}) { return ok(...) })`
              : `.${r.method.toLowerCase()}("${r.path}", (c) => ok({ id: c.params.id }))`,
        after: `.${r.method.toLowerCase()}("${r.path}", (${suggested}) => ok(...))`,
        verify: "hyper optimize --json",
      })
    }

    // 6e. Unused `query` destructuring on pure route
    if (r.signals.hasUnusedQuery && r.tier === "native-direct-pure") {
      out.push({
        id: "perf-unused-query-destructure",
        impact: "low",
        safety: "safe",
        scope: "route",
        title: `\`${label}\` destructures \`query\` without reading it`,
        route: label,
        currentTier: r.tier,
        targetTier: r.tier,
        estimatedGain: "Skips `parseQueryFromRawUrl(req.url)` on every request",
        why: "Destructuring `query` in a pure arrow handler causes `buildBunRoutes()` to parse the URL query string before every handler call.",
        fix: "Remove `query` from the handler parameter destructuring.",
        before: `({ params, query }) => ok({ id: params.id })`,
        after: `({ params }) => ok({ id: params.id })`,
        verify: "hyper optimize --json",
      })
    }

    // 6f. Middleware ordering: expensive response transforms before cheap rejection guards
    if (r.middlewareTags.length >= 2) {
      for (const rule of EXPENSIVE_AFTER_CHEAP_GUARDS) {
        const expIdx = r.middlewareTags.indexOf(rule.expensive)
        if (expIdx === -1) continue
        const laterGuard = r.middlewareTags.slice(expIdx + 1).find((t) => rule.guards.includes(t))
        if (laterGuard !== undefined) {
          out.push({
            id: "perf-middleware-order",
            impact: "medium",
            safety: "safe",
            scope: "route",
            title: `\`${label}\` runs \`${rule.expensive}\` before \`${laterGuard}\``,
            route: label,
            estimatedGain:
              "Rejects unauthorized / rate-limited requests before response buffering/hashing",
            why: `Placing \`${rule.expensive}\` outside \`${laterGuard}\` wraps and processes error responses from rejected requests unnecessarily.`,
            fix: `Register \`${laterGuard}\` before \`${rule.expensive}\` so rejected traffic short-circuits immediately.`,
            before: `app.use(${rule.expensive.replace("@hyper/", "")}()).use(${laterGuard.replace("@hyper/", "")}(...))`,
            after: `app.use(${laterGuard.replace("@hyper/", "")}(...)).use(${rule.expensive.replace("@hyper/", "")}())`,
            verify: "hyper optimize --json",
          })
        }
      }
    }
  }

  // 7. Wildcard `.page("/*", ...)` coexisting with `/api/*` routes without an explicit `/api/*` 404 boundary
  if (
    appFlags.pagePaths.includes("/*") &&
    routes.some((r) => r.path.startsWith("/api/")) &&
    !routes.some((r) => r.path === "/api/*")
  ) {
    out.push({
      id: "page-api-not-found-boundary",
      impact: "low",
      safety: "safe",
      scope: "app",
      title: 'Wildcard `.page("/*", ...)` has no `/api/*` JSON 404 boundary',
      estimatedGain:
        "Prevents unknown `/api/*` requests from receiving SPA HTML instead of JSON 404",
      why: 'With `.page("/*", index)`, unmatched paths fall through to the SPA HTML bundle. Unknown API calls like `GET /api/typo` will return `200 text/html` unless `/api/*` is explicitly terminated.',
      fix: 'Register `.all("/api/*", () => notFound())` alongside your API routes.',
      after: '.all("/api/*", () => notFound())\n.page("/*", index)',
      verify: "hyper routes",
    })
  }

  // 8. `@hyper/csp` paired with `.page()` in development
  if (appFlags.pageCount > 0 && appFlags.plugins.some((p) => p.name === "@hyper/csp")) {
    out.push({
      id: "page-csp-hmr-dev",
      impact: "low",
      safety: "architecture",
      scope: "app",
      title: "`@hyper/csp` is active alongside `.page()` HTML bundles",
      estimatedGain:
        "Avoids broken React Fast Refresh HMR in development while keeping strict CSP in production",
      why: "Bun's development HMR client injects an inline script and WebSocket connection that a strict `script-src 'self'` CSP blocks in dev mode.",
      fix: 'Gate strict CSP to production (`NODE_ENV === "production"`) or relax `connect-src` / `script-src` only in development.',
      verify: "hyper optimize --json",
      securityNote: "Keep strict CSP enabled in production builds.",
    })
  }

  return out
}
