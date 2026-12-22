# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `hyper build --smol` bakes Bun's smaller GC heap into the binary. It lowers RSS for services with a small live heap, but slows allocation-heavy apps.
- `memoryCache({ maxEntries, maxBytes })` options.
- `valibotConverter` now emits length and range limits, formats, patterns, defaults, titles, descriptions, and examples, and supports strict objects, records, tuples, variants, and intersections.
- Components have display names, such as "JWT auth" for `auth-jwt`, shown in `hyper add`, `hyper list`, `hyper init`, and the docs. Search matches them too. Import paths and `hyper add auth-jwt` are unchanged. The name is set with `hyper.title` in the component's `package.json`.

### Changed

- Components are named after what they do, without the `Plugin` suffix: `cors()`, `csp()`, `cron()`, `health()`, `llmsTxt()`, `log()`, `devMcp()`, `authRateLimit()`, `staticFiles()`, `proxy({ prefix })`, and `webhook({ path })`. The old names still work and are marked deprecated.
- Docs and the `ai`, `todo`, and `workspace-api` examples use Valibot instead of Zod. Every Standard Schema validator still works, and the Zod and ArkType converters are unchanged.
- `memoryCache()` is now an LRU bounded to 10,000 entries and 64 MiB by default. It was unbounded.
- Async handlers with a request timeout allocate less and resolve one microtask earlier.
- Compiled binaries are about 5 MB smaller and idle about 2 MB lower: core no longer blocks `bun compile --trim` from removing `eval`, the interpreter, and `node:crypto`.

### Deprecated

- `corsPlugin`, `cspPlugin`, `cronPlugin`, `healthPlugin`, `llmsTxtPlugin`, `hyperLog`, `devMcpPlugin`, `authRateLimitPlugin`, `staticPlugin`, `proxyPlugin`, and `webhookPlugin`. Use the new names above.
- `trpcPlugin()` and `openapiPlugin()`. Neither ever did anything, although the docs said they mounted endpoints. Use `trpcHandler()` and `openapiHandlers()`.

### Security

- **Requests no longer share `ctx`.** Without `.derive()`, every request used the same context object, so concurrent requests could read each other's `ctx.user`, `ctx.session`, and other values set by middleware or plugins, and later requests could read values left by earlier ones. This affects 0.1.0 through 1.0.1. Update with `hyper update core`.
- **`authJwtPlugin()` now requires a valid token.** It only added the `route.auth()` helper, although the docs said it protected the whole app. Routes that should stay public, such as login, need `meta: { auth: false }`. `authJwt()` was not affected.

### Fixed

- Validation errors report field names for validators that use `{ key }` path segments, such as Valibot. The path was `"[object Object]"`.
- Environment errors no longer contain the rejected value. With Valibot or ArkType, an invalid `DATABASE_URL` could appear in logs and in the HTTP 500 body.
- `hyper openapi` now uses the project's installed `openapi-valibot`, `openapi-zod`, or `openapi-arktype` converter. Schemas without Standard JSON Schema support were written as a plain `{ "type": "object" }`.
- `trpcHandler()` and `trpcToHyper()` work with tRPC v11 routers. Every call returned HTTP 500. tRPC error codes now map to their HTTP status.
- The `production` template's CORS, `/healthz` probes, and logging now work, as does logging in the `ai` template. The plugins were registered on a mounted sub-app, where their hooks don't run. Existing projects need to move those `.use()` calls to the exported app.
- `wrapDrizzle()` keeps the client's other methods. `db.select()` and the rest were `undefined` on the wrapped client.
- Corrected docs and README examples that used options, methods, or imports that don't exist.
- `memoryLimiter()`, `memorySessions()`, and the idempotency `memoryStore()` now reclaim expired keys that are never read again. They previously grew for the life of the process.

## [1.0.1] - 2026-12-22

### Added

- Interactive Clack-style CLI UX with zero runtime dependencies: searchable grouped component picker (`hyper add`), interactive setup wizard (`bun create hyper` / `hyper init`), spinners, styled tables, and unified LCS hunk diffs (`hyper diff`).
- New `ai` (OpenAPI 3.1 + Scalar `/docs` + MCP) and `production` (logging, CORS, rate limiting, `/healthz` probes, Scalar `/docs`) scaffolding templates.
- New `hyper doctor [--fix]` command to diagnose toolchain, `tsconfig.json` alias & DOM libs, peer deps, local drift, and registry health.
- New `hyper remove` (`rm`) command to uninstall registry components with reverse-dependency safety checks.
- Per-command `--help`, fuzzy `"Did you mean?"` suggestions, global `-C`/`--cwd`, `--flag=value` parsing, and redesigned 24-bit truecolor `HYPER` terminal wordmark matching `hyperjs.ai`.

### Fixed

- Scaffolded apps include DOM TypeScript libs so `bun run dev` (`bun --hot --check`) typechecks the copied core source.
- `@hyper/testing` now declares `expect-type` in `peerDependencies` so `hyper add testing` prompts/installs it.

## [1.0.0] - 2026-12-21

First stable release.

### Added

- Native `Bun.serve` routing for static and parameterized routes, HTTP/2,
  `reusePort`, `maxRequestBodySize`, and `staticJson()`.
- AOT builds through `hyper build`, with `--aot`, `--trim`,
  `--no-compile-runtime`, `--explain`, `--aot-order`, and `--strict`.
- zstd content negotiation in `@hyper/compress`.
- TechEmpower-style and in-process HTTP benchmark suites.
- hyperjs.ai homepage, component registry, OG card, and favicon.

### Changed

- Toolchain is Bun 1.5: `bun check`, `bun lint`, `bun fmt`, and `bun test`.
- Request hot path uses compiled native routes, a static router map, and
  prebaked responses.
- `create-hyper` and `@usehyper/cli` publish as `1.0.0`.
- Registry components publish as `1.0.0`.
- `hyper version` reports the CLI package version.
- npm packages expose `bin` through JavaScript launchers so `npm publish` keeps the `create-hyper` and `hyper` commands.

## [0.1.0] - 2026-04-23

Initial public preview. API shape is expected to be stable for the 0.x
line; behavior changes will be called out in the changelog.

### Added

- Core runtime (`@hyper/core`): fluent `route.<method>(path).body(...).handle(...)`
  builder, Standard Schema validation (zod/valibot/arktype), groups and plain-object
  routers, typed `ctx`, middleware with output access, `app({...})`
  boot with env parsing, `.throws({...})` / `.errors({...})` error catalogs,
  `.example()` contracts, `.actionable()`, `.timeout(ms)`, `.staticResponse(res)`
  for native `Bun.serve` static routes, `app.invoke()` shared dispatch for HTTP
  / RPC / MCP / actions.
- `Hyper` class entrypoint (and `hyper()` factory alias): one polymorphic
  `.use()` composes `Hyper` sub-apps (honoring their own constructor
  `prefix`, or re-prefixed via `.use("/v1", sub)`), `HyperPlugin` instances,
  middleware, single `Route` / `Route[]`, `GroupBuilder` / `RouteGroup`, and
  ESM namespace objects. `.listen(port?)` binds `Bun.serve` with a dev
  banner and SIGTERM/SIGINT drain handlers wired in. CLI tooling sets
  `HYPER_SKIP_LISTEN=1` so the same module acts as both server entrypoint
  and introspection manifest (`hyper openapi`, `hyper routes`, `hyper bench`).
- Secure-by-default baseline: HSTS (production-only), method-override rejection,
  1MB body cap, JSON prototype-pollution guard, path traversal guard, request
  timeouts (global + per-route), strict CORS (`*` is hard-rejected unless
  `allowAnyOrigin: true`), JSON serialization that never echoes back secrets.
- Auth hardening: 32-byte minimum on JWT and session secrets with an explicit
  `allowShortSecret: true` opt-out, CSRF double-submit via `csrfGuard()`
  middleware, automatic rate-limiting of `meta.authEndpoint: true` routes via
  `authRateLimitPlugin`.
- Reliability middleware: `@hyper/idempotency` (Idempotency-Key with caching +
  concurrency lock), `@hyper/cache` (SWR + ETag + stampede protection),
  `@hyper/rate-limit` (token bucket + auth plugin), `@hyper/otel` (tracing +
  SLO recorder), `@hyper/compress` (gzip + brotli content-negotiated),
  `@hyper/csp` (CSP / COEP / COOP with nonce support).
- Persistence: `bun:sqlite` store implementations for cache, idempotency,
  rate-limit, and session.
- Integrations: `@hyper/auth-jwt` (HS256 / RS256 + `route.auth()`),
  `@hyper/session` (encrypted signed-cookie sessions), `@hyper/cors`,
  `@hyper/openapi` with pluggable schema converters (`@hyper/openapi-zod`,
  `@hyper/openapi-valibot`, `@hyper/openapi-arktype`), `@hyper/mcp` JSON-RPC 2.0
  server, `@hyper/client` codegen (with `--result-types` for `Result<T, Errors>`
  tagged unions), `@hyper/trpc` two-way bridge, `@hyper/msgpack`,
  `@hyper/subscribe` (SSE), `@hyper/dev-mcp` (dev-mode introspection server),
  `@hyper/log` structured logger with `/wrap-queries` ORM instrumentation and
  subpath exports for bun-sql / drizzle / prisma.
- Testing (`@hyper/testing`): `app.test()`, `fakeRequest`, `assertResponse`,
  `memoryKv` / `memoryDb` / `memoryRateLimiter`, `testClock`, `captureEvents`,
  `mockPlugin`, `mockCtx`, `snapshotManifest`, `signJwtHS256`, `fuzzRoute`
  with built-in attack corpus, type-level `expectTypeOf` / `expectRoute`.
- CLI (`@usehyper/cli`): `init`, `dev --test`, `build`, `openapi`, `test --fuzz
--types --reporter=junit`, `typecheck`, `env --check --unsafe-print`,
  `routes`, `client <out> --result-types`, `mcp --audit`, `add` / `diff`
  registry-driven scaffolding, `bench --tests`, `security --check`, `version`.
- Scaffolder (`create-hyper`): `bun create hyper <app>` with starter templates.
- Documentation: top-level README, getting-started guide, testing guide,
  secure-by-default reference, seven integration recipes.

### Performance

- Zero-allocation hot path: pathname extracted via `indexOf`, `URL` /
  `URLSearchParams` / `Headers` / response-headers `Headers` allocated
  lazily via a shared prototype with getters+setters, precompiled
  middleware chains at route-build time, pre-baked secure headers on
  response helpers with a `finalize()` fast-path, conditional
  `AsyncLocalStorage` wrapping (skipped when no env schema is declared).
- In-process benchmark on the hello app (`hyper bench --tests`):
  **p50 ≈ 2.0 µs, ≈ 410k rps** per simple route on the dev machine,
  heap allocation delta ≈ 1.4 MB across 10k iterations.

### Infrastructure

- Monorepo workspace across 24 packages, all at `0.1.0`.
- 191 tests across 40 files, covering happy paths, secure-default edge
  cases, fuzz corpus, and a real `Bun.serve` end-to-end harness.
- GitHub Actions workflow running test / typecheck / bench --tests /
  security --check gates on every PR.
