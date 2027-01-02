# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **`@hyper/clerk` (1.1.0):** added opt-in OAuth access token verification through `oauthClientIds`, so one middleware accepts session tokens from a Clerk frontend and OAuth tokens from CLIs and MCP clients (PKCE, OAuth 2.1). Enabling OAuth also requires `oauthAudience`, because Clerk otherwise skips audience checks and a token minted for another service would be accepted. Unlisted client IDs and tokens without a user fail closed, two policies on one Clerk client stay isolated, blank client IDs and audiences are refused at boot, and leaving `oauthClientIds` unset keeps the session-token-only default.
- **`@hyper/connect` (1.0.0, #20):** new component for serving Connect (JSON & Protobuf, unary, GET idempotent queries, and server streaming) and gRPC-Web services alongside REST routes on the same Hyper port — running inside Hyper's full middleware, auth, rate-limit, security-header, and `ctx` pipeline across Bun, Node.js, and Cloudflare Workers, with `getHyperContext()` / `contextValues` bridging, default unary + mid-stream error redaction (`HyperError` → Connect code mapping), bounded `maxBytes` (`413` / `resource_exhausted`), isolated per-shutdown stream aborting, CORS header helpers, and fail-fast HTTP `415` on native `application/grpc` (which requires HTTP/2 trailers unavailable on Fetch `Response`).

### Fixed

- **Workspace:** overrode `glob`, `minimatch`, and `@isaacs/nonrecursive-glob-match` to patched releases so `bun audit` no longer fails on the Sentry bundler plugin's transitive copies of those packages.
- **`@hyper/core` (#83):**
  - Prevented `app.dispose()` from double-disposing bootless plugins after a failed-boot rollback (`bootPlugins()` now rolls back only boot-owning plugins so external resources owned by bootless plugins stay intact across retries and are disposed exactly once by `app.dispose()`, regardless of plugin registration order or `loadEnv()` failures).
  - Fixed multiplicative rollback in `bootPlugins()` when multiple async `context()`/`.decorate()` plugins precede a later boot failure, and guarded `startBoot()` against starting a new leaked boot after `app.dispose()` has begun.
  - Updated `limitBody()` to trigger upstream `reader.cancel(err)` without awaiting it before `controller.error(err)` so slow, hanging, or throwing upstream `cancel()` callbacks cannot stall `413` responses (and guarded `readBytesCapped()`'s `releaseLock()` during `413` cancellation).
  - Hardened server & request lifecycles: fixed a TDZ `ReferenceError` in `serveNode()` when given an already-aborted `AbortSignal` and unified its HTTP/app shutdown drain budget, caught `startServer()` bind errors in async strict `launchServer()` so booted plugins dispose cleanly instead of causing unhandled rejections, cleared `#built` in `Hyper.close()` + rejected double `Hyper.listen()` without `close()`, brought `Bun.serve({ routes })` into strict parity with `BootedState.wrapRequest`, and preserved earlier derived `ctx` fields for `request.onError` when a subsequent `derive()` throws.
- **`@hyper/core` (1.7.7):** `serve()` and `.listen()` now decide `websocket` presence with an explicit branch instead of a conditional spread, so both `Bun.serve` call sites type-check in projects that keep TypeScript's default `exactOptionalPropertyTypes: false`, where the spread widened optional properties to `| undefined` and matched neither branch of Bun's exclusive option unions (`TS2345` with `@types/bun@1.5.0`).

## [1.8.0] - 2026-12-29

Multi-runtime Web Standards, Cloudflare Workers, and Node.js adapters (`@hyper/core/cloudflare`, `@hyper/core/node`, `hyper init --runtime`, `deriveRequest()`, and cross-runtime conformance suite), compile-time `TypedMiddleware` context narrowing, `@hyper/neon` Managed Better Auth integration, configurable `validationErrorStatus` and `onValidationError`, seamless `hyper update` peer-dependency/env/transitive-dependency handling, and React 19 SSR benchmarks.

### Added

- **`@usehyper/cli`:** added `--install` and `package.json`-aware missing peer dependency detection/installation to `hyper update` (shared via `registry/peers.ts` with `hyper add`), surfaced newly pulled or transitively bumped dependency components, new `.env.local` additions, and file add/update/removal breakdowns in both human and `--json` output, and fixed `hyper add --diff` / `--view` to apply the configured `runtime` rewrite on `core/platform.ts`.
- **`@hyper/core`:** exported `deriveRequest(req, opts)` (backed by compile-time `makeDerivedRequest` in `@hyper/core/platform`) and `originalRequest(req)` for runtime-safe `Request` URL/header/body derivation across Bun, Node.js (both native Undici `Request` and lazy `NodeIncomingRequest`), and Web Standards runtimes while preserving adapter bindings (`ctx.env` / `executionCtx`), deferred trackers (`waitUntil`), `invoke()` context overrides, verified `clientIp()`, and `WeakMap<Request>` plugin lookups.
- **Cross-runtime conformance suite & CI Node matrix:** added a shared conformance suite (`packages/core/src/__tests__/conformance-suite.ts` + `runtime-conformance.test.ts`) and production middleware stack verification (`tools/__tests__/runtime-packages.test.ts`) running across Bun `app.fetch()`, Bun `.listen()`, real Node.js (`app.fetch()`, `node.serve()`, `node.createListener()`), and compiled bare Cloudflare Workers bundles, plus a mandatory non-skipping Node 22 & 24 CI matrix job.
- **`@hyper/core`, `@hyper/openapi` (#79):** added app-level (and per-route `meta`) `validationErrorStatus` (default `400`, e.g. `422`, propagated through `SchemaValidationError.status` → `errorWireStatus()` for `@hyper/log`/`@hyper/evlog`/`@hyper/otel` parity and OpenAPI `includeDefaultErrors`) and pre-`onError` `onValidationError` hook for sanitizing or mapping schema validation and body-parse errors (`SchemaValidationError`, `invalid_json`, `invalid_form_data`, `prototype_pollution_rejected`, `json_too_deep`, `too_many_form_fields`) into a `HyperError` or `Response` while preserving security headers, route `headers`, `formatError`, and `onResponse`.
- **`@hyper/neon` (1.0.0):** new component that verifies Neon Managed Better Auth tokens (EdDSA, against the branch's JWKS, with `iss` and `aud` pinned to the auth URL's origin) and puts `{ userId, email, name, emailVerified, role, organization, claims, token }` on `ctx.auth`, so `requireSession()` works the same as with the other auth providers.
- **`@hyper/env`:** added the `neonAuthEnv()` preset for `NEON_AUTH_BASE_URL` and `NEON_AUTH_JWKS_URL`.
- **`@hyper/core`, `@hyper/effect` (Web Standards, Cloudflare Workers & Node.js):**
  - Added compile-time conditional platform drivers via `@hyper/core/platform` (`platform/bun.ts` for `"bun"`, `platform/web.ts` + pure RFC 6265 `WebCookieMap` for `"workerd"` / `"worker"` / `"default"`, and `platform/node.ts` with `node:async_hooks` `AsyncLocalStorage` + `node:crypto` `timingSafeEqual` for `"node"`) — zero runtime `if/else` platform branching, zero Web fallback bytes in Bun bundles, and zero `Bun.*` / `Buffer` / `node:*` imports in bare Cloudflare Workers bundles (no `nodejs_compat` required).
  - Added first-class `@hyper/core/cloudflare` adapter (`cloudflare.serve(app)`, optional `cloudflare<Bindings>()` for typed `ctx.env` / `ctx.executionCtx`, per-request `env` isolation, zero-closure `defer()` → `executionCtx.waitUntil()` forwarding, and lazy fail-closed `CF-Connecting-IP` → `clientIp()` binding). `new Hyper().env(schema)` validates Worker `env` and exposes it as `ctx.env`.
  - Added `--runtime bun|cloudflare|node` (and interactive runtime picker) to `hyper init` / `bun create hyper`, `"runtime"` in `hyper.config.json` so copy-in installs bind `src/hyper/core/platform.ts` per runtime with zero `nodejs_compat`, and a dedicated `/docs/hosting/cloudflare` guide.
  - Added `@hyper/env` `defineEnvSchema()` and `e.binding<T>()` so the same lazy env schema can validate Bun/Node process env or Cloudflare Worker bindings.
  - Added first-class `@hyper/core/node` adapter (`node.serve(app)` / `serveNode()` and `node.createListener(app)`) for latest stable Node.js (v22+) with lazy `NodeIncomingRequest` (`instanceof Request === true`), synchronous zero-`ReadableStream` `ServerResponse` flushing with exact `Content-Length`, backpressure-aware streaming & SSE, lazy socket `clientIp()`, graceful `SIGTERM`/`SIGINT` draining, and `Symbol.asyncDispose`.
  - Added shared pre-compiled monomorphic zero-`RequestContext` pure-input & static-response fast paths on `app.fetch()` (`runtime/fetch-compiler.ts`) and eliminated per-request routing closures in `app.ts`, including prebaked HTTP + production HTTPS (HSTS) `ResponseInit` objects for Cloudflare Workers, Node.js, Deno, and in-process Bun dispatch.
  - Replaced `Bun.CookieMap` in `@hyper/core` and `@hyper/effect` with runtime-agnostic `CookieMapLike` (`platform.createCookieMap()`).
- **`@hyper/core`, `@hyper/auth-jwt`, `@hyper/api-key`, `@hyper/basic-auth`, `@hyper/session`, `@hyper/webhook`, `@hyper/effect`:** added zero-runtime-cost compile-time context narrowing via `TypedMiddleware<Errs, AddedCtx>` (`MergeCtx`, `MergeMwCtx`, `MiddlewareCtx`, `MiddlewareListCtx`, `RouteOptsCtx`) across per-route `{ use: [...] }`, `app.use(mw)` (isolated from `.derive()` to match runtime execution order), `group().guard({ use: [...] })` (with fail-closed scoped isolation), `route.<verb>().use(mw)`, `.ws({ use: [...] })`, and `EffectHyper`. Built-in middleware (`authJwt()` including `loadUser` return-type inference, `apiKey()`, `basicAuth()`, `session()`, and route-level `webhook()`) now narrow `ctx` automatically without `declare module` boilerplate.
- **Benchmarks (`tools/bench-react.ts`, `bun run bench:react`):** added reproducible React 19 Static SSR (`renderToStaticMarkup` / `renderHtml`) and Streaming SSR (`renderToReadableStream` / `renderStream` / Node `renderToPipeableStream`) benchmarks across Hyper, Elysia v2 RC, Elysia, Hono, h3, Fastify, and Express (`apps/website/lib/react-benchmark-data.json`).

### Fixed

- **`@hyper/core`, `@hyper/better-auth`, `@hyper/inngest` (#81):** fixed `500` errors on Node.js (`node.serve()` and `app.fetch()`) when deriving a `Request` for `rawBody: true` routes, `app.mount()`, `@hyper/better-auth`, or `@hyper/inngest` (lazy `NodeIncomingRequest` + Undici `duplex: "half"`), preserved Cloudflare Worker `ctx.env`, `executionCtx.waitUntil()`, and `invoke()` context overrides through `app.mount()`, and replaced `RegExp.escape()` in the core router with a portable character-class escaper so mixed route segments (e.g. `/files/:name.:ext`) work on Node.js 22 LTS.
- **`@hyper/health`, `@hyper/timing`, `@hyper/idempotency`, `@hyper/workos`, `@hyper/log`, `@hyper/otel`, `@hyper/webhook`:** removed unconditional `Bun.nanoseconds()`, `Bun.CryptoHasher`, `Bun.CookieMap`, top-level `node:fs/promises`, and `process.stdout` dependencies so all of these packages run cleanly on Node.js and bare Cloudflare Workers, and wired `originalRequest()` into `@hyper/otel` `traceHeaders()` and `@hyper/webhook` middleware so trace propagation and pre-verified webhook state survive `rawBody: true` request wrapping.
- **`@hyper/core`** preserves Cloudflare bindings, `executionCtx.waitUntil()` and custom deferred trackers when `rawBody` wraps a request to enforce its size limit.
- **`@hyper/core` (#72, #73, #74, #78):**
  - Explicit route `headers` (e.g. `cache-control: no-store`) are now preserved on error responses across `app.fetch()`, `Bun.serve` native routes, validation errors, and custom `formatError`, and take precedence over staged `ctx.responseHeaders`.
  - `limitBody()` now wraps `rawBody: true` streams lazily (`ReadableStream` with `highWaterMark: 0`), leaving incoming chunked streams unread until the handler consumes `req.body` and cancelling upstream on `413`.
  - `app.dispose()` now runs plugin `dispose()` hooks even when called before `ready()` or the first request while another plugin requires boot (`needsBoot`).
  - `HyperPlugin.request.before` now receives matched route `params` and can return a `Response` (sync or async) to short-circuit before body parsing, schema validation, and the route handler while preserving security headers, route headers, and `onResponse` hooks.
- **`@hyper/effect`, `@hyper/evlog` (#75):**
  - `EffectHyper.use()` now recognizes `HYPER_PLUGIN_EXTEND` builder extensions (including `evlog()` and `cloudflare<Bindings>()`) at runtime and widens `Ctx` types accordingly.
  - `@hyper/evlog` now preserves `EvlogError` metadata (`status`, `why`, `fix`, `links`) when wrapped as `cause` on unmapped 500 `HyperError`s from Effect handlers, while explicit `catchTag`/`onError`/`onDefect` mappers keep precedence.
  - Guarded `causeToOutcome` inside async `fiber.addObserver` so throwing error mappers reject cleanly instead of hanging.
- **Registry CI (#77):** added `bun run registry:versions` (`tools/check-registry-versions.ts`) and wired it into `.github/workflows/registry.yml` on PRs so published component file changes cannot ship without a version bump.
- **`@hyper/core`:** Cloudflare Worker `ctx.env` now reaches `.derive()`, `.decorate()`, and plugin `request.before` hooks; request env is frozen so a handler cannot poison later requests that share the same Worker env object.
- **`@hyper/core`:** invalid Cloudflare Worker `env` on the first request now returns `500` instead of `503`, matching later requests and keeping schema details out of the client body.
- **`@hyper/core/node`:** `HEAD` responses now include the same `Content-Length` as the corresponding `GET`, and invalid `Host` headers (e.g. containing `/`, `?`, `#`, or whitespace) fail closed with `400 Bad Request` before URL construction.

### Changed

- **`@hyper/core`:** switched default plaintext responses to single-argument `new Response(body)` (avoiding per-request `Headers` cloning across Bun, Cloudflare Workers, and Node), made `extractPathname()` single-pass, and hoisted warm `app.fetch()` dispatch out of per-request closures.
- **`@hyper/core/cloudflare`:** `cloudflare.serve()` binds Worker `env` / `executionCtx` / `CF-Connecting-IP` on the request itself with a single monomorphic shape, keeping Worker fetch overhead near zero.
- **`@hyper/core/node`:** added lazy Web Standard `NodeFastResponse` (`instanceof Response === true`, zero global monkey-patching, tree-shaken out of Bun/Workers bundles) and monomorphic `NodeIncomingRequest` with direct `ServerResponse.writeHead` header records, bypassing undici `Response` / `ReadableStream` overhead on Node.js HTTP responses.
- **`@hyper/core` (`1.7.1`):** extended the zero-`RequestContext` pure-input fast path in `classifyHandler()` / `bun-routes.ts` to support `req` (`HANDLER_REQ`) alongside `params`, `query`, and `body`, and pre-compiled sync/async response finalizers (`finishSync` / `onAsyncErr`) so async pure routes (such as `renderStream(..., { signal: req.signal })`) avoid per-request `RequestContext` and `.then()` closure allocations.
- **`@hyper/react` (`1.0.1`):** lazily prebaked `Headers` and `ResponseInit` for `renderHtml()` / `renderStream()`, eliminated full-markup `.toLowerCase()` copying in `renderHtml()`, and added a zero-spread fast path for default / `{ signal }` calls in `renderStream()` (+20% Static SSR throughput).

## [1.7.0] - 2026-12-29

Official React 19 & Bun 1.5 fullstack support (`.page()` `HTMLBundle` + automatic HMR, `@hyper/tanstack-query` with `<HyperQueryProvider>`, `@hyper/react` SSR/React Email, and `hyper init react`), end-to-end compile-time `.throws()` error contracts & `TypedMiddleware<Errs>`, OpenAPI 3.1 automatic `securitySchemes` / RFC 9457 `problemJson()` / `multipart/form-data` binary schemas, MCP `outputSchema`, and 400-route scaling benchmarks (`bench:scale`).

### Added

- **`@hyper/core`, `@hyper/react`, `@hyper/tanstack-query`, `@usehyper/cli`:** added official React 19 & fullstack support:
  - `@hyper/core`: tree-shakable `.page(path, bundle)` (`runtime/pages.ts`) for Bun 1.5 `HTMLBundle` mounting with automatic `development: { hmr: true, console: true }` outside production, wildcard + `preRoute` (CORS/OPTIONS) non-shadowing, `app.fetch()` parity, fail-closed middleware/sub-app checks, `inspectPerformance()` findings (`page-api-not-found-boundary`, `page-csp-hmr-dev`), and `hyper routes` `PAGE` output; compiles into single-binary `$bunfs` executables via `hyper build`.
  - `@hyper/tanstack-query`: route-typed TanStack Query v5 integration (`createHyperQuery<App>()` built on `@tanstack/query-core` with `query`, `infiniteQuery`, bounded `stream` via `experimental_streamedQuery`, `mutation` with declarative typed `invalidate`, `skipToken`, `DataTag`-branded `queryKey`, and `queryFilter`) plus official `@hyper/tanstack-query/react` (`createHyperQueryContext<App>()` → `<HyperQueryProvider>`, `useHyper()`, `useHyperClient()`).
  - `@hyper/react`: pure React 19 primitives (`createIsomorphicClient<App>()` for in-process SSR dispatch, `unwrapResult()`) and `@hyper/react/server` (`renderStream()` with `AbortSignal` cleanup and shell error redaction, `renderHtml()`, `renderMarkup()` for React Email, `serializeState()`, and `hydrationScript()` with XSS/nonce validation).
  - `@usehyper/cli`: added `hyper init react` fullstack starter template (React 19 + TanStack Query v5 + Tailwind v4 + Bun 1.5 HMR + `.page()`).
- **Website:** added a homepage “What developers are saying” section with static Twitter-style cards quoting public posts about Hyper, laid out as a full-width equal-height grid of compact cards.
- **`@hyper/core`, `@hyper/auth`, `@hyper/auth-jwt`, `@hyper/api-key`, `@hyper/basic-auth`, `@hyper/session`:** wired zero-hot-path-overhead compile-time error contracts end-to-end across `.throws()` (on `route.<verb>`, `Hyper` verb options, and `group().guard({ throws })`), `TypedMiddleware<Errs>`, and branded auth/CSRF middlewares (`requireSession()`, `authJwt()`, `apiKey()`, `basicAuth()`, `csrfGuard()`); added `unwrapComposedSchemas()` for composed guard schema introspection, `AUTH_MIDDLEWARE_TAGS`, and `ERROR_FORMAT_SYMBOL`; extended opt-in `validateResponses()` to validate and sanitize returned 4xx/5xx JSON responses against `.throws()` schemas.
- **`@hyper/core`, `@hyper/client`, `@usehyper/cli`, `@hyper/mcp`:** added `throwsSchemas` and `headers` descriptors (plus composed guard schema flattening) to `toClientManifest()`, added `outputSchema` (MCP `2025-11-25`) and `throws` to `toMCPManifest()` / `tools/list` plus structured `HyperError` data on `-32602` RPC errors, upgraded `hyper client --result-types` codegen with discriminated per-status `.throws()` narrowing, typed `params`/`headers`/wildcard `*` inputs, `Blob | File` binary schemas, custom error field preservation, and `--base-url` flag support, and updated `extractError()` to parse RFC 9457 `application/problem+json` responses (`title`, `detail`, `type`, `instance`).
- **`@hyper/openapi`, `@hyper/openapi-valibot`, `@hyper/openapi-zod`:** added automatic `components.securitySchemes` & per-operation `security` detection from Hyper auth middleware tags (`meta.auth: false` opt-out, `meta.security` override, and top-level `securitySchemes` / `security` / `tags` config), automatic `problemJson()` detection (`application/problem+json` + hoisted `ProblemDetails` schema), opt-in `includeDefaultErrors` (`400`/`401`/`403`), automatic `multipart/form-data` detection for binary `File`/`Blob` schemas (`v.file()`, `v.blob()`, `v.instance(File)`, `z.file()`) and `meta.contentType` overrides, accurate HTTP status descriptions, `204`/`304` empty-content omission, `anyOf` merging for overlapping `responses` + `throws`, composed guard `allOf` parameter flattening, wildcard `*` path params, and status-targeted response examples.
- **Benchmarks (`tools/bench-scale.ts`):** added `bun run bench:scale` measuring 25-vs-400 route startup & RSS (No validator, Valibot, Zod v4), authenticated + validated + structured-logged real-app workload, and 400-route typed `Hyper` + `createRpcClient` typecheck speed (`apps/website/lib/scale-benchmark-data.json`).

### Changed

- **`@hyper/core` & `@hyper/client`:** hoisted `compilePureJsonPost()` above `invokeDirect`/`runParsed` closure allocation and shared `RuntimeConfig`-level error responders in `http/request.ts`, fast-pathed `isBunNativePath()` and removed per-request closures and single-capture allocations in `Router.walk()`, deduplicated SSE framing with a UTF-8 byte-length fast path in `client/sse.ts`, switched `IGNORED_PROPS` to a lazy `Set` in `client/rpc.ts`, lazy-initialized top-level collections in `core/http/ws.ts`, `core/runtime/server.ts`, `mcp/server.ts`, and `mcp/audit.ts`, and stripped baked security headers from `problemJson()`/`problem()` templates so `security.headers: false` is respected consistently.

## [1.6.0] - 2026-12-28

`hyper optimize` performance profiler & `@hyper/core/inspect`, end-to-end typed RPC client (`createRpcClient`, SSE/WebSocket RPC, per-status `Result` unions), WinterCG `Hyper.mount()`/`all()`, `ctx.defer()`, `GroupBuilder.guard()`, `startup: "strict" | "retry"` boot modes, Bun 1.5 AOT fast paths & `STRICT_SECURITY` preset, CLI obsolete-file reconciliation, and a 23-finding full-workspace security hardening pass.

### Added

- **`@hyper/core`, `@usehyper/cli`, `@hyper/dev-mcp` & `agent-rules`:** added zero-bundle-delta `@hyper/core/inspect` (`inspectPerformance()` and `analyzeAppFindings()`), the hybrid `hyper optimize [entry]` CLI profiler (exact `Bun.serve` route compilation tiers, transparent `package-perf.json` runtime profile rail, lexer-aware static source & `package.json` implementation rules with `file:line` pointers, optional `--bench` with `meta.examples` support, on-brand human terminal UI, `schemaVersion: 1` `--json`, and auto-selected `--format agent` Markdown with security guardrails), the `analyze_performance` tool in `@hyper/dev-mcp` combining production route tiers with live `DevRecorder` latency stats, and optimization workflow guidance in `AGENTS.md`.

- **`@hyper/core` & `@hyper/client`:** added typed SSE streaming (`SseResponse` brand, `sseJson()` with deterministic `x-hyper-sse-encoding: json`, shared bounded `parseSseStream()`, and `Transport.stream()`), typed WebSocket `.subscribe()` (`WsRouteDef` in `RouteMap`, `WsRouteOpts.response`, `Transport.wsUrl()`, and bounded `RpcWebSocket` with `.send()`, `.on()`, `.close()`, and `[Symbol.asyncIterator]()`), and discriminated per-status `Result` unions (`StatusResult` across `TypedResponse`, `RouteBuilder.responses()`, and `RouteOpts.responses`) in `createRpcClient` and `routerToClient`.
- **`@hyper/core`:** added `Hyper.all()`, `GroupBuilder.all()`, and WinterCG `Hyper.mount(prefix, handler, opts?)` (`routing/mount.ts`) supporting `(req) => Response` and `{ fetch(req) }` handlers with percent-encoding-safe prefix stripping (`stripPrefix` default `true`, invariant under nested `parent.use()` sub-app remounting), `rawBody` `bodyLimitBytes` caps, verified `clientIp()` propagation, error sanitization, `STRICT_SECURITY` headers, `server` header stripping, and strict `app.fetch()` / `.listen()` parity.

- **`@hyper/core` & `@hyper/client`:** added zero-runtime-cost compile-time route maps (`RouteDef`, `RouteMap`, `HyperContextExtension`) across `Hyper`, `RouteBuilder`, `TypedRoute`, `GroupBuilder`, `.router()`, and plugins (`@hyper/auth`, `@hyper/evlog`, `@hyper/effect`), plus `createRpcClient<typeof app>()` (zero-codegen end-to-end typed Proxy RPC client with TanStack Query compatibility, `resultTypes` mode, path-traversal guards, and automatic `multipart/form-data` encoding for `File`/`Blob` fields) and full input/output inference on `routerToClient()`.
- **`@hyper/core` & `@hyper/effect`:** added zero-overhead `ctx.defer(fn)` on `HandlerCtx`, `RouteBuilder.derive()`, `GroupBuilder.derive()`, `resource()`, and `MiddlewareArgs` for non-blocking post-response background work (FIFO order, per-task error isolation, 64-task per-request cap, late-call rejection after response finalization, and graceful draining on `dispose()` / `close()` / `SIGTERM`).
- **`@hyper/core`:** added auto-coerced, prototype-safe Standard Schema validation for `multipart/form-data` routes (preserving raw `FormData` on untyped routes), repeated-key array collection + prototype-key rejection for `application/x-www-form-urlencoded`, fail-closed `DEFAULT_MAX_FORM_FIELDS` (`1_000`) DoS protection, and exported `formDataToObject()`.
- **`@hyper/core`:** upgraded `GroupBuilder` with typed `.derive()`, fluent and callback-scoped `.guard({ params?, query?, headers?, use? })` (composing guard and per-route Standard Schemas fail-closed, including on static routes and `group.call()`), and typed verb methods (`.get`/`.post`/`.put`/`.patch`/`.delete`/`.head`/`.options`) with route-map preservation in `Hyper.use(group)`.
- **`@hyper/core` & `@hyper/effect`:** added `app.ready()` (rejects with the original boot error for `export default` and tests) and `startup: "strict" | "retry"` on `new Hyper()` / `.listen()` — `"strict"` (default) boots `defineEnv()`, `.decorate()`, and plugin `build()` hooks before opening the port (synchronously for sync schemas/plugins, failing fast without opening the port on error); `"retry"` opens the port immediately, retries in the background with 1s–30s exponential backoff, and answers `503 Service Unavailable` with `Retry-After` (including on static routes under `.listen()`) until ready ([#56](https://github.com/pontusab/hyper/issues/56)).
- **`@hyper/core`:** added typed per-route `.derive()` on `RouteBuilder` (runs in `.use()` registration order, tagged with `@hyper/core:derive`, merges onto per-request `ctx`) and exposed `responseHeaders: Headers` on `HandlerCtx`.
- **`@hyper/core`:** added composable, tree-shakeable `validateResponses({ mode?: "throw" | "log" })` plugin (`0 B` when unused) that validates and sanitizes handler outputs against `.responses()` Standard Schemas, stripping undeclared fields and failing closed with a generic `500` without logging raw payloads.

### Changed

- **`@hyper/core`:** added conservative boot-time arrow-handler shape classification (`runtime/handler-shape.ts`, replacing `isZeroArgArrow()`) so native `Bun.serve` routes skip `RequestContext` allocation (and per-request `.then()` closures on body-only JSON POSTs) for pure destructured `({ params })`, `({ query })`, `({ params, query })`, `({ body })`, and `({ params, body })` handlers (including minified `prop: alias` bindings), inlined the single-key ASCII fast path in `parseQueryFromRawUrl()` (`-23.9%` in Bun 1.5 AOT), pre-hoisted `ResponseInit` templates in `compileJsonPost()`, and memoized `RequestContext.defer` on `LazyRequestExtras`.
- **`@hyper/core` (BREAKING):** per-request response security headers, HSTS, method-override rejection, and hard per-handler timeouts are now **opt-in** via `STRICT_SECURITY` (or individual `security` flags). `DEFAULT_SECURITY` sets `headers: false`, `rejectMethodOverride: false`, and `requestTimeoutMs: 0` (relying on Bun's idle timeout unless `.timeout()` or `requestTimeoutMs` is set), while keeping body-boundary guards (`bodyLimitBytes: 1_048_576`, `rejectProtoKeys: true`, `maxJsonDepth: 64`, and `server` header stripping) always on — so default `new Hyper()` apps hit the zero-overhead fast path out of the box with no separate "minimal" mode. `hyper security --check` reports `sec-headers`, `sec-method-override`, and `sec-timeout` as warnings when off and passes them under `STRICT_SECURITY`. Response helpers (`ok()`, `created()`, `text()`, `html()`, `noContent()`, `staticJson()`, `coerce()`, `errorResponse()`) no longer bake security headers into their shared templates; headers are applied once in `finalize()` when enabled. HSTS is resolved once per app revision instead of reading `NODE_ENV` per response.
- **`@hyper/core`:** replaced the async-only lifecycle fallback with a single-frame, sync-first `dispatchLifecycle()` pipeline (`derive`, `before`, `after`, `onError`, `preRoute`, and sync Standard Schema `params`/`query`/`headers` validation allocate zero Promises and zero closures on synchronous paths), lazily prebaked `STRICT_SECURITY` JSON/text/error `Headers` and `ResponseInit` templates (`+14–17%` throughput under `STRICT_SECURITY`), added fast-path JSON array responses and zero-init `Response.json()` in `ok()`/`coerce()`, added compiled `Bun.serve` fast paths for `.derive()`-only, `STRICT_SECURITY`, and sync input-schema `GET` routes, collapsed JSON POST timeouts into single-Promise `settle()`, added monomorphic static `GET`/`POST` maps in `Router`, threaded `socketFramed` through `app.fetch(req, server)` fallback routes, made `RouteBuilder.derive()` sync-first, and converted `RuntimeConfig`/`PreparedRoute`/`CompiledHooks` to fixed-shape classes for Bun 1.5 AOT.
- **`@hyper/core`:** further tightened synchronous and compiled `Bun.serve` hot paths — upgraded `instance.routes` to a boot-aware getter so `.decorate()` / `defineEnv()` apps recompile once into warm native routes after `ready()`, added direct route `.derive()` compilation and specialized 1/2-layer middleware chains in `compileRouteChain()`, eliminated closure allocations on sync `onSuccess`/`onError`/`onFinish` paths, specialized static vs parameterized `compileDirectHandler()` and single-derive `compileDeriveHandler()`, switched `compileInputGetHandler()` to construct `RequestContext` only after validation passes, added `isPlainResolvedJsonValue()`, `EMPTY_APP_CTX` sentinel, branchless `hasProtoKey()`, single-lookup `Router.matchStatic()`, cached `Hyper.#builtFetch`, and extended unframed `app.fetch()` `fastJsonPost()` to handle omitted `Content-Length` with bounded `readBytesCapped()`.
- **`@hyper/core`:** consolidated core runtime dispatch and native `Bun.serve` route compilation — replaced 15 lazy header/init singletons in `response.ts` with a single 8-slot bitmask cache, extracted shared `withMutableHeaders()`/`writeHeaderOverrides()` and sync-first `runHookChain()` helpers across `defaults.ts`, `context.ts`, `plugins.ts`, and `dispatch.ts`, unified duplicate Bun route compilers (`compileInputGetHandler`/`compileDeriveHandler`/duplicate param closures) onto `dispatchLifecycle()` and a single warm direct compiler with a conservative zero-arg arrow (`isZeroArgArrow()`) fast path and 1-arg `new Response(out)` JSC fast-path calls, unified `Router` trie walking and `allow()`, made `instance.routes` lazy, and tightened the hello-world minified bundle ceiling in `trim.test.ts` (`40.7 KB` → `33.5 KB`, `-17.7%`) while lifting AOT `GET /json` throughput to `324k req/s` (`#1` across all 12 benchmarked frameworks).
- **Benchmarks (`tools/bench-techempower.ts`, `tools/bench-suite.ts`, `README.md`, website):** hardened the HTTP benchmark runner with strict HTTP `200` + frame-size + connection-drop validation, 5 shuffled 10 s trials with fresh server processes, full-run reservoir latency percentiles (`p50`/`p99`), optional `TFB_CLIENT=bombardier`, official Elysia v2 AOT plugin builds (`elysia/plugin/aot/bun`), pinned competitor versions + git SHA provenance, `e.listen()` wiring and `/derive` benchmarking in `tools/bench-suite.ts`, explicit `16 pipelined` plaintext labels everywhere, and synced `README.md` with `apps/website/lib/benchmark-data.json`.
- **`@hyper/otel` (BREAKING):** `otel()` now defaults `acceptTraceparent` to `false` (and `traceHeaders()` no longer forwards untrusted inbound `traceparent`/`tracestate` headers without an active span unless `otel({ acceptTraceparent: true })` ran or `{ trustIncoming: true }` is passed), preventing unauthenticated clients from suppressing tracing (`-00`) or forcing 100% sampling (`-01`) on public APIs.
- **`@hyper/core`:** optimized hot-path dispatch, memory footprint, and default-security overhead without weakening defaults — added an allocation-free iterative fast path + single-pass miss detection to `Router` (`walk()`), stackless prebaked 404 responses in `noRouteResponse()`, inline sync string/plain-object responses with native prebaked-`Headers` cloning for `responseHeaders`/`cookies()` in `finishOutput()`, 7-field 64-byte JSC-cell `RequestContext` storing `responseHeaders` directly without a `LazyRequestExtras` wrapper, fused single-Promise `settle()` for async request timeouts, zero-allocation `applyDefaultHeadersDirect()`, single-pass `assertSafeJson()` depth + prototype-key validation, single-pass ASCII `parseStrictContentLength()`, closure-free `parseQueryFromRawUrl()`, and single-Promise `fastJsonPost()` in `app.fetch()`.

### Fixed

- **`@hyper/core`:** fixed `lifecycleJsonPost()` passing shared `booted.staticCtx` as an owned per-request context when `formatError` is configured without app-wide `.derive()`, preventing cross-request `ctx` mutation or frozen-object `500` errors on `.derive()` POST routes under `.listen()`.
- **`@hyper/core`:** fixed `app.fetch(req, null)` falsely matching initial `currentIpServer = null` and enabling socket-framed body-limit bypass on unframed `ReadableStream` bodies, and aligned unframed whitespace-only JSON POST bodies (`"   "`) to return `400 invalid_json` in strict RFC 8259 parity with `Bun.serve` and `parseJsonBody()`.
- **`@hyper/core`:** gated `Bun.serve` native static route shortcuts on `rt.hooks.derive.length === 0` and `!rt.checkUrl` so static routes enforce `.derive()` auth, `rejectMethodOverride`, and production HSTS on `.listen()` in parity with `app.fetch()`; restored all 6 default security headers on HTTP 404 responses and on responses that already carry `x-content-type-options` under `STRICT_SECURITY`; preserved `route.meta.headers` on default `Bun.serve` routes while stripping `server` header overrides in `writeDefaultHeaders()`; fixed async `body` Standard Schema rejection and post-validation handler throws in `finishValidatedBody()`, route `timeoutMs` enforcement on JSON POST fast paths, bounded streaming on unframed `ReadableStream` bodies with spoofed small `Content-Length` headers (including `rawBody` routes), `413` preservation on body read errors, immutable `Response` header safety in `bootUnavailableResponse()`/`noRouteResponse()`, and `Symbol` context key preservation in `sub-app.ts`.
- **`@usehyper/cli`:** reconciled obsolete component files across `hyper update`, `hyper add`, `hyper diff`, `hyper remove`, and `hyper doctor` ([#55](https://github.com/pontusab/hyper/issues/55)) — `applyComponents()` now computes final whole-lock ownership before touching disk, deletes unmodified exclusively-owned obsolete files via non-recursive `unlink()`, prunes empty subdirectories strictly inside `baseDir` via `rmdir()`, preserves files moved between or shared by components, handles macOS case-only renames safely, blocks atomically on edited obsolete files (unless `--force`) or tampered/symlinked/protected control paths, runs the same preflight for `hyper update --dry-run --json` as apply, surfaces obsolete files (clean vs locally edited) in `hyper diff` and `hyper add --diff`, and adds a non-fatal `untracked-files` warning in `hyper doctor` for pre-existing orphaned files under installed component directories.
- **Full-workspace security audit (23 findings across 15 packages):**
  - **`@hyper/webhook`:** decoded each `/`-delimited path segment independently in `decodePath()` to match `@hyper/core`'s `Router.decodeSeg()`, closing a signature-verification bypass on dynamic routes via malformed `%XX` in another segment.
  - **`@hyper/cache` & `@hyper/core`:** flushed (and cleared) staged `RequestContext` `cookies()` and `responseHeaders` onto responses before `isShareable()` runs so responses setting cookies, `Cache-Control: private|no-store`, or `Vary` via context helpers are never cached across callers.
  - **`@hyper/upstash`:** passed `nextSigningKey: nextSigningKey ?? currentSigningKey` to `@upstash/qstash`'s `Receiver` and omitted forwarding `Upstash-Region` when explicit keys are configured (stopping silent fallback to ambient `QSTASH_*` env keys), and added lock `owner` tokens with atomic Lua `eval` compare-and-delete/pexpire in `upstashIdempotencyStore()`.
  - **`@hyper/session`:** rejected empty (`""` / 0-byte) secrets in `validateSessionSecret()` even when `allowShortSecret: true` is set.
  - **`@hyper/proxy`:** enforced `ENCODED_TRAVERSAL` on prefix-scoped `proxy({ prefix, target })` when `target` has no base path and `stripPrefix` is `false`.
  - **`@hyper/effect`:** threw `HyperError` outcomes from `runEffect*` into `@hyper/core`'s error pipeline (and cleared staged side effects on raw `Response` failures) so Effect failures drop staged `cookies()`/`responseHeaders` and execute `request.onError` and `formatError`.
  - **`@hyper/evlog`:** isolated per-build `env.secrets` redaction state via `context()` + private symbol so sharing an `evlogPlugin()` across builds or `testApp()` clones cannot clobber redaction.
  - **`@hyper/oauth`, `@hyper/dev-mcp`, `@hyper/mcp`, `@hyper/testing`, `@hyper/cron`:** preserved valid `hyper.oauth` transaction cookies until `state` is verified, matched mixed intra-segment and relative-path `meta.internal` routes in `dev-mcp`, guarded `config.toolScopes` and cron `PRESETS` lookups with `Object.hasOwn`, and used `..%2f` traversal payloads that survive WHATWG `new URL()` in `fuzzRoute()`.
  - **`@usehyper/cli`:** added symlink-safe `resolveSafeProjectPath()` (`realpath` + per-segment `lstat`) across registry read/write/delete and `compressDir()` sidecars; validated `registryUrl` (HTTPS or loopback HTTP, no credentials/query/fragment, `redirect: "error"`, timeout, size cap), remote `component.name`/`version` match, and manifest `file.sha256`; blocked sensitive control-file drops (`bunfig.toml`, `.git/**`, `.npmrc`, `.env*`, `package.json`, `hyper.*.json`) and `@base/` escapes; tightened `isValidPeerDep()` to strict semver/dist-tags across `add` and `init`; added `sanitizeTerminal()` stripping CSI/OSC/DCS/C1/C0 sequences across CLI views and diffs; and made `hyper security` fail on non-finite/`<= 0` global or per-route `bodyLimitBytes`.
- **`@hyper/log`:** redacted snake_case, camelCase, and kebab-case spellings of secret names alike (`accessToken`, `access-token`, `access_token`), added `id_token`, `client_secret`, and `private_key` to the built-in defaults, and made `log({ redact })` extend those defaults instead of replacing them, keeping `password` and other secrets masked.
- **`@hyper/core`:** isolated mounted sub-app `.decorate()` singletons strictly to their sub-app's routes (stopping parent-app leakage and sibling sub-app collisions while preserving boot and `dispose()` lifecycles), added pre-parse `assertJsonDepthText()` before `JSON.parse()` on WebSocket frames and removed `<any>` from `WsSocketData`, fixed `validateResponses()` `null -> 204` / `HEAD` / `Blob` / multi-`Set-Cookie` handling, widened `RouteBuilder.derive()` to lazily expose full `{ req, url, ctx, params, query, headers, cookies, responseHeaders }`, stripped `Server` and handled immutable `Response` overrides in `prepareStaticResponse()` even under `MINIMAL_SECURITY`, backed `group.call()` with `RequestContext`, closed percent-encoded `?%5Fmethod=` override bypass in `urlHasQueryKey()`, normalized `resource()` trailing slashes with lazy `url`/`cookies`/`responseHeaders`, made `acceptsEncoding()` case-insensitive on `encoding`, and guarded `invoke()` path params with `Object.hasOwn`.
- **`@hyper/core`:** flushed `cookies().set()` / `cookies().delete()` and `responseHeaders` onto outgoing `Response` objects across all dispatch paths (`app.fetch()`, `Bun.serve` default & `MINIMAL_SECURITY`, sync/async handlers, JSON POST fast path, and immutable `Response.redirect()` responses), stripping `server` headers, preserving multi-value `Set-Cookie`, and keeping zero overhead when unused.
- **Workspace-wide security & architecture alignment:** audited and aligned all remaining workspace packages (`idempotency`, `proxy`, `msgpack`, `rate-limit`, `cache`, `ip-filter`, `health`, `otel`, `circuit-breaker`, `csp`, `etag`, `llms-txt`, `subscribe`, `timing`, `compress`, `context-storage`, `client`, `trpc`, `openapi`, `openapi-valibot`, `testing`, `create-hyper`, `auth-jwt`, `webhook`, `upstash`, `arcjet`, `api-key`, `basic-auth`, `workos`) with `@hyper/core` 1.5.0 standards — caller-scoped idempotency & `Range`/`206` bypass, unconditional forwarded-header stripping in `proxy`/`arcjet`, fail-closed `ip-filter` & `auth-jwt` falsy-user/global-prototype fixes, atomic SQLite rate-limiting + `[Symbol.asyncDispose]`, `msgpack` bounds/depth guards, `workos` cookie validation & rotated `Set-Cookie` preservation, `trpc` 5xx redaction, `client` cross-origin header protection & SSE byte caps, `tagMiddleware()` adoption, and truthful `"sideEffects": false` lazy initialization.

## [1.5.0] - 2026-12-24

Modular 6-domain `@hyper/core` re-architecture (~59% smaller bundle, standalone tooling, composable `defineEnv`/`decorate`/`derive`, `tagMiddleware`, `[Symbol.asyncDispose]`), `@hyper/evlog` wide-event observability, and a full repo-wide security & code-quality hardening pass across all packages and `@usehyper/cli`.

### Added

- **`@hyper/core` (1.5.0):** reorganized core into 6 single-responsibility domains (`runtime/`, `routing/`, `http/`, `security/`, `schema/`, `tooling/`), added composable `defineEnv()`, `decorate()`, and `derive()` plugins with explicit `"root" | "scoped"` sub-app mount enforcement, added native `[Symbol.asyncDispose]` on `HyperApp` (`await using api = app(...)`), and added unified standalone `invoke()`, `testApp()`, `toOpenAPI()`, `toMCPManifest()`, and `toClientManifest()` helpers accepting either `HyperApp` or `Hyper`.
- **`@hyper/evlog`:** native [evlog](https://www.evlog.dev) wide-event observability integration with one-line `evlog(config)` setup (accepts `evlog.config.ts` directly without manual `initLogger`/`toLoggerConfig`/`toMiddlewareOptions` boilerplate), automatic `ctx.log` typing (`ForkableLogger`), `useLogger()`/`getLogger()` via `AsyncLocalStorage`, `log.fork()` and `log.audit()`, `EvlogError` & `HyperError` bridging (compatible with RFC 9457 `formatError`, keeping `EvlogError.internal` strictly in server logs), safe-by-default PII + `env.secrets` redaction, sanitized `X-Request-Id`, deferred streaming emission for SSE/NDJSON/AI SDK responses, graceful `dispose()` drain flushing, and full `app.fetch()` / `Bun.serve` / `invoke()` parity.

### Fixed

- **`@hyper/core`:** `readTextBody()` no longer skips reading `req.body` when `Content-Length: 0` is spoofed on a request carrying a body, closing a `bodyLimitBytes` bypass on `app.fetch()`.
- **`@hyper/core`:** `timingSafeEqualStr()` now checks UTF-8 byte length instead of UTF-16 `.length` so multi-byte inputs cannot throw `RangeError`; `problem()` preserves multi-value `Set-Cookie` headers and strips `server`; static string shorthand routes respect `security: { headers: false }`; `isClientError()` / `errorWireStatus()` recognize Bun's `413` body-limit rejection; added WeakMap-backed `resolveRequestId()` / `setRequestId()` / `getRequestId()`.
- **`@hyper/core`:** unified `VERSION` export with `package.json` (`1.5.0`) instead of stale `"1.0.0"`.
- **`@hyper/session`:** encapsulated `SessionHandle` internals with `#private` fields so `Object.keys(ctx.session)` and `JSON.stringify(ctx.session)` can never expose the HMAC signing secret or internal state.
- **`@hyper/oauth`:** enforced OIDC UserInfo `sub` verification (no longer swallowed by fallback `catch`) and allow-listed profile merging, added `redirect: "error"` on upstream token/userinfo/discovery fetches, enforced Microsoft `consumers` vs `organizations` tenant-class `tid` checks, applied `extraParams` before security params, verified `state` before clearing cookies on `?error=`, rejected empty secrets even with `allowShortSecret`, and fixed relative `errorRedirect` `#fragment` handling.
- **`@hyper/mcp` & `@hyper/dev-mcp`:** applied baseline `applyDefaultHeaders` across MCP & protected-resource responses, replaced duck-typed RPC errors with `McpRpcError` (stopping internal error message leaks), failed closed on omitted RFC 8707 `audience` unless `allowMissingAudience: true`, masked form-urlencoded & non-JSON bodies with recursion depth cap in `dev-mcp`, blocked `meta.internal` routes & dev-mcp self-invocation, clamped ring-buffer `limit` against `RangeError`, and validated tool arguments strictly.
- **`@hyper/effect`:** enforced registered `effectMiddleware` on `.use(effectRoute)`/`.router()` with preserved mixed middleware ordering and `middlewareTags`, made `#mountEffectSubApp()` fail closed on root-only config and isolated sub-app error maps, forwarded `server` in `EffectHyper.fetch()`, sanitized SSE frames against CR/LF/NUL injection with pull-based backpressure, stopped leaking query strings in tracing spans and raw `TimeoutError` messages in `504` responses, preserved parent `Layer` on `effectRoute.catchTag()`, and isolated `testApp()` runtime disposal.
- **`@hyper/log`, `@hyper/evlog`, `@hyper/sentry`, `@hyper/cron`:** eliminated `_logRequestId`/`_logStartedAt` leaks via `@hyper/core`'s WeakMap request-ID helpers, sanitized `X-Request-Id`, added prototype-safe depth-capped redaction, bounded `axiomDrain`/`fileDrain` queues + timeouts + `[Symbol.asyncDispose]()`, lazily initialized ALS/integrations/caches (`"sideEffects": false`), fixed `cron` interval overflow/`maxRuns: 0`/eager timezone checks, and added graceful `drain()` + `[Symbol.asyncDispose]()` with per-boot isolation.
- **`@hyper/env` & `@hyper/static`:** enforced trimmed `minLength` on `e.secret()`, rejected non-string/number coercion to `0` in `e.int()`/`e.port()`, scoped `hyperEnv()` `source`, enforced `clientPrefix` & overlap checks on `extends`, fixed `static` `realpath` cache poisoning, blocked symlinks to dotfiles, preserved `Vary`/`Set-Cookie` and stripped `server`, returned minimal `416` headers, and hardened byte-range parsing.
- **`@usehyper/cli`:** replaced static runtime `@hyper/core` imports in `client`/`mcp`/`openapi` commands with lazy `loadComponentModule("core")` (fixing external installs), sandboxed lockfile paths in `remove`/`doctor`, validated env-writer keys/newlines, `peerDeps` names (`--`), and registry slugs, fixed ANSI `table()` truncation, JUnit-on-failure, `--port` validation, and string-aware JSONC trailing-comma stripping.
- **`@hyper/testing`:** tightened `fuzzRoute()` attack corpus so `X-HTTP-Method-Override`, prototype-pollution payloads, deeply nested JSON (`>64` levels), and spoofed `Content-Length: 0` oversized bodies require strict `400`/`413` rejections rather than accepting any `< 500` response.

### Changed

- **`@hyper/core` (breaking — 1.5.0):** slimmed `HyperApp` to the pure HTTP runtime (`fetch`, `routes`, `websocket?`, `routeList`, `config`, `dispose`, `[Symbol.asyncDispose]`), moving `invoke()`, `testApp()`, `toOpenAPI()`, `toMCPManifest()`, and `toClientManifest()` to standalone exports, adding `tagMiddleware()`, moving `env`/`decorate`/`derive` on `app()` to `plugins: [defineEnv(...), decorate(...), derive(...)]`, unifying `RouteCapabilities` (`body` + `ws`), renaming `HyperApp.__config` → `config` and `GroupBuilder._buildGroup()` → `toRouteGroup()`, and cutting bare `app()` minified bundle size by ~59% (`56.5 KB` → `23.3 KB`) while keeping 100% secure defaults.
- **Repo-wide modular architecture & code standard:** decomposed large single-file packages (`@hyper/effect`, `@hyper/evlog`, `@hyper/cron`, `@hyper/static`, `@usehyper/cli` UI) into domain-focused modules matching `@hyper/core`, standardized on `tagMiddleware()`, lazy prebaked `Headers` (truthful `"sideEffects": false`), strict typing without `as any`/`as never` escapes, and codified the bar in `AGENTS.md`.
- **`README.md`:** labeled the minimal-mode benchmark row explicitly (`Hyper (minimal)`), updated the component count (`53`), and tightened copy.

## [1.4.0] - 2026-12-23

First-class WebSockets, RFC 9457 Problem Details, OAuth 2.1 / OIDC client & MCP resource server, type-safe `@hyper/env`, 11 third-party integrations, and per-package performance telemetry.

### Added

- **First-class WebSocket routes (`app.ws()`) in `@hyper/core`:** Bun-native `Bun.serve({ websocket })` pub/sub (`ws.subscribe`/`ws.publish`), typed path params and Standard Schema message validation, middleware and `.derive()` running before HTTP upgrade, default cross-site WebSocket hijacking (`Origin`) protection (`allowedOrigins` / `allowAnyOrigin`), prototype-pollution and JSON depth guards, bounded frame/idle/backpressure defaults, subprotocol negotiation, sub-app composition, and crash-proof sync/async callback isolation ([#22](https://github.com/pontusab/hyper/issues/22)).
- **Pluggable `formatError` and RFC 9457 Problem Details (`problemJson()`, `problem()`) in `@hyper/core`:** opt-in `formatError` hook on `new Hyper({ formatError })` / `app({ formatError })` covering thrown `HyperError`s, validation failures, `404`, `405` (preserving `Allow`), method-override rejections, and unhandled `500`s with full `app.fetch()` / `.listen()` parity and fail-closed fallback ([#27](https://github.com/pontusab/hyper/issues/27)).
- **`@hyper/oauth`:** zero-dependency OAuth 2.1 and OpenID Connect login client with mandatory PKCE `S256`, HMAC-SHA256 signed `HttpOnly` transaction cookies, JWKS ID-token verification (`iss`, `aud`, `exp`, `nonce`), RFC 9207 issuer checks, automatic session ID rotation, open-redirect sanitization, `ctx.auth` / `requireSession()` integration, generic `oidc()` discovery, and presets for Google, GitHub, Microsoft, Discord, and Linear ([#18](https://github.com/pontusab/hyper/issues/18)).
- **OAuth 2.1 Resource Server support in `@hyper/mcp`:** optional `oauth` configuration and `protectedResourceMetadata()` helper implementing RFC 9728 `/.well-known/oauth-protected-resource` discovery, RFC 8707 audience binding, and RFC 6750 Bearer `WWW-Authenticate` challenges including per-tool `insufficient_scope` (`403`) incremental consent ([#19](https://github.com/pontusab/hyper/issues/19)).
- **`@hyper/env`:** zero-dependency type-safe environment variables and secrets for Bun with Standard Schema v1 builders (`e.*`), `secret()` auto-redaction in `console.log`/`Bun.inspect`/`JSON.stringify`/`@hyper/log`, Bun-native hosting presets (`fly()`, `railway()`, `render()`, `vercel()`), integration presets, and `toEnvExample()`.
- **Integrations, each installed on its own:** `@hyper/better-auth`, `@hyper/clerk`, `@hyper/supabase`, `@hyper/workos`, `@hyper/stripe`, `@hyper/polar`, `@hyper/sentry`, `@hyper/posthog`, `@hyper/flags` (LaunchDarkly, PostHog, and other OpenFeature providers), `@hyper/inngest`, `@hyper/upstash`, and `@hyper/arcjet`.
- **Shared bases:** `@hyper/auth` (`ctx.auth`, `requireSession()`) and `@hyper/billing` (checkout and customer portal routes). The integrations install them when needed.
- **`webhookEvents()` in `@hyper/webhook`:** a route with one typed handler per event type, for any Standard Webhooks sender or a service's own SDK.
- **`isClientError()` in `@hyper/core`** tells the caller's mistakes from the app's, for error reporters.
- The MCP audit and `hyper security --check` recognize `requireSession()`.
- **Per-package performance & bundle telemetry (`tools/bench-packages.ts`):** reproducible `Bun.build` bundle delta and interleaved hot-path `app.fetch()` overhead measurements for all 54 packages, exposed via a compact impact icon + popover on every package doc page, `/r/index.json`, `/r/<name>.json`, `/mcp`, `hyper add <pkg> --info`, and `hyper list`.

### Fixed

- Handlers using rest parameters (`(...args) => ...`), default parameters (`(c = {}) => ...`), or `arguments` now always receive the request context across `app.fetch()`, `.listen()`, middleware chains calling `next(value)`, and `@hyper/effect` ([#49](https://github.com/pontusab/hyper/issues/49)). Also inlined `trackServer()` and non-parameterized JSON fast paths in Bun native route compilation.
- `@hyper/webhook` rejected every delivery signed with a Supabase secret in the `v1,whsec_…` form.
- The CLI spinner stayed on one line. Long status text no longer wraps and reprints every frame.

### Changed

- **Faster default-security hot path:** SIMD pre-check in `urlHasQueryKey`, fast inline `currentIpServer` check, and a dedicated secure JSON POST fast path in `compileJsonPostHandler`.
- Disclose Hyper's minimal benchmark preset next to results in `README.md`, `/docs/benchmarks`, and the homepage chart, rename "Real-world" to "Params + POST", and add CPU cooldown pauses plus a `hyper-default` target to `tools/bench-techempower.ts` ([#50](https://github.com/pontusab/hyper/issues/50)).
- Interactive CLI prompts, help, `hyper add`, and `hyper list` use shorter labels and quieter output.

## [1.3.1] - 2026-12-22

Broad security hardening across core and 11 first-party components: JSON nesting depth limits, strict `Content-Length`/query/`file()`/`redirect()` boundary guards, static symlink sandboxing, path-scoped proxy SSRF protection, dual-stack rate-limit isolation, RFC 7515 JWT hardening, bounded in-memory stores, and uniform MCP JSON-RPC input validation.

### Security

- **JSON nesting depth cap (`security.maxJsonDepth`, default `64`).** Deeply nested JSON payloads are rejected with `400 json_too_deep` under both `app.fetch()` and `.listen()` (preventing stack-overflow / CPU DoS), while small payloads skip scanning completely.
- **Core boundary hardening.** Strict integer validation on `Content-Length` prevents malformed headers (`""`, `"-1"`, `"1e2"`) from dropping bodies or bypassing `bodyLimitBytes`; query parsing strips `__proto__`, `constructor`, and `prototype`; `file()` rejects null bytes; `redirect()` rejects CR/LF/NUL control characters.
- **`@hyper/static` blocks symlink escapes outside `root`.** Files, index files, SPA fallbacks, and precompressed sidecars are checked with `realpath()` and refused with `403` unless `followSymlinks: true` is opted in.
- **`@hyper/proxy` blocks path-scoped `target` traversal.** Requests whose rewritten pathname escapes a target URL's base path are refused with `502`.
- **`@hyper/rate-limit` unwraps dual-stack IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`)**, canonicalizes IPv6 `/64` prefixes, and bounds `memoryLimiter({ maxEntries })` (`100_000` default) so unique keys cannot exhaust memory.
- **`@hyper/auth-jwt` rejects RFC 7515 `crit` header extensions and non-base64url token malleability.**
- **Bounded memory & uniform input validation across components.** Route-level `webhook()` enforces `maxBytes` on `rawBody` routes; `csp()` JSON-encodes `reportUri` and rejects CR/LF/`;` injection at boot; `apiKey()` strips CR/LF from `realm`; `memoryStore()` (`@hyper/idempotency`) and `memorySessions()` (`@hyper/session`) cap entries (`maxEntries`, default `100_000`); `@hyper/mcp` and `@hyper/dev-mcp` parse JSON-RPC bodies through core's `parseJsonBody()` (enforcing size, depth, and prototype-key guards) and recognize dual-stack loopback `::ffff:127.0.0.1`.

## [1.3.0] - 2026-12-22

Security hardening across core, CLI, session, cache, log, and API key auth, plus single-file `AGENTS.md` agent rules. Some changes tighten behavior: look for **Breaking**.

### Security

- **`.router()` no longer publishes unprefixed/unprotected duplicates.** Routes added with `Hyper.router()` were registered a second time by `app()`, bypassing the app's prefix and middleware (or failing with `Duplicate route` without a prefix).
- **Mounted sub-apps preserve `.derive()`, `.decorate()`, plugin `dispose`, and scoped plugin hooks (`before`, `after`, `onError`), and fail closed on app-wide config.** Guards in `.derive()` and plugins such as `authRateLimit()` now run on mounted sub-app routes instead of being dropped. **Breaking:** mounting a sub-app with app-wide plugin hooks (`preRoute`, `onResponse`, `onNotFound`, `context`, `build`), `env`, or `security` throws at startup instead of silently ignoring them; move those to the root app.
- **Calling `next()` twice can no longer skip middleware.** Chains of three or more middleware no longer share a mutable index counter, so retry middleware re-runs intermediate auth checks instead of bypassing them.
- **`hyper env --check` no longer prints secrets.** When no `env` schema is declared it prints `no env schema` instead of dumping `process.env`; when a schema is declared it prints variable names only unless `--unsafe-print` is passed.
- **`cache()` skips requests with a `Range` header**, so partial requests neither poison cached full files nor receive a cached `200` body.
- **`@hyper/log` automatically redacts `env.secrets`.** Names and dot-paths listed in `env.secrets` are merged into the log redaction set at startup and marked on parsed env via `getSecretPaths()`.
- **`apiKey()` rejects every falsy return value from `verify`** (`0`, `""`, `NaN`, `false`, `null`, `undefined`).
- **Static responses carry default security headers under `.listen()`.** `route.<verb>().staticResponse()` bakes default headers and route `meta.headers` overrides once when building Bun's native route table, matching `app.fetch()` with zero per-request JS overhead.
- **`csrfGuard()` binds CSRF tokens to the active session ID.** Tokens are derived with HMAC-SHA256 from the session ID, rotated on login and `ctx.session.regenerate()`, and cleared on `ctx.session.destroy()`, so a cookie planted before login no longer works afterward.

### Fixed

- If a plugin fails during startup, earlier plugins that already built are disposed before the next request retries boot.

### Changed

- `agent-rules` installs only `AGENTS.md`, which now has the examples from `.grok/rules/hyper.md`.

## [1.2.0] - 2026-12-22

Fixes from a round of issues and wider tests. Some change behavior: look for **Breaking**.

### Added

- `authJwt()` verifies tokens signed with a private key: `jwksUrl` for identity providers such as Auth0, Clerk, or Cognito, and `publicKey` for a single key. RS256/384/512, ES256/384, and EdDSA.
- `responses` on a route describes what it sends. OpenAPI, MCP manifests, and generated clients use it, so `api.users.get()` is typed without naming the type.
- `hyper compress <dir>` writes `.zst`, `.br`, and `.gz` files for `staticFiles({ precompressed: true })`.
- `traceHeaders(c)` in `otel` passes a trace on to other services.
- `rateLimit()` and `authRateLimit()` pass `ctx` to `key`, to count per user.
- Optional health checks: `{ check, required: false }` is reported without failing `/readyz`.
- `http3` server option.
- `request.onResponse` plugin hook, which runs for every response, including errors and `404`.
- `lockMs` option in `idempotency()`.
- Redis stores for more than one server: `@hyper/session/redis`, `/rate-limit/redis`, `/cache/redis`, and `/idempotency/redis`. They use Bun's built-in client.
- `bodyLimitBytes` and `rawBody` per route, so an upload can be larger than other requests and streamed instead of held in memory.
- `retry` on events in `sse()` and `subscribe()`, and `lastEventId` in `subscribe()` handlers.
- `touch(id, ttlMs)` on session stores, to extend a session without writing its data.
- `acceptsEncoding()` in core.
- `request.onNotFound` plugin hook, for fallback pages.
- `renew(key, ttlMs)` on idempotency stores.
- `drainTimeoutMs` in `listen()`.
- `converters` in `snapshotManifest()`.
- A guide to roles and permissions.

### Changed

- **Breaking:** a path that exists with other methods returns `405` and `Allow` instead of `404`. `OPTIONS` on it returns `204`.
- **Breaking:** static text routes such as `.get("/health", "ok")` answer only their own method (and `HEAD`). They answered every method.
- **Breaking:** `otel()` continues the trace in an incoming `traceparent` header. Set `acceptTraceparent: false` on public APIs.
- **Breaking:** `idempotency()` no longer stores server errors, `408`, `409`, `425`, or `429`, so a retry runs the handler.
- **Breaking:** `ctx.log.info()`, `.warn()`, and `.error()` write their own event. They ended the request's event, so its status and duration were lost, and later calls were dropped.
- **Breaking:** `session()` saves only what was passed to `ctx.session.set()`. Changing an object from `ctx.session.get()` without setting it again was saved by some stores.
- **Breaking:** an oversized body has the error code `body_too_large` everywhere. Some requests got `payload_too_large`.
- **Breaking:** a repeated query key is a list. `?tag=a&tag=b` gave only `"b"`; it's now `["a", "b"]`, and a `400` if the schema wants one value.
- **Breaking:** the client sends strings as JSON unless you set a `content-type` header. They arrived as invalid JSON.
- **Breaking:** on `SIGTERM`, requests still open after 9 seconds are closed, so that cleanup always runs.
- **Breaking:** `hyper remove` refuses to delete files you changed. Pass `--force`.
- `hyper build` always builds. Its cache missed changes in imported files.
- The `proxy()` timeout covers only the wait for a response, not the download.
- Responses without a body, such as `notFound()`, no longer claim to be JSON.
- `application/*+json` bodies are parsed as JSON everywhere, and types that only contain the word, such as `application/x-ndjson`, nowhere.
- `cron()` prints the error of a failed job that has no `onError`.
- `compress()` compresses streams as they arrive instead of waiting for the end.
- `log()` records declared errors below `500` as warnings, and adds the status to error events.
- `staticFiles()` sends the smallest compressed file the client accepts, and ignores ones older than the original.
- `csp()` and `timingPlugin()` cover errors.
- `hyper add` and `hyper update` write nothing when a changed file would be overwritten. They wrote the other files.

### Removed

- **Breaking:** the names deprecated in 1.1.0: `corsPlugin`, `cspPlugin`, `cronPlugin`, `healthPlugin`, `llmsTxtPlugin`, `hyperLog`, `devMcpPlugin`, `authRateLimitPlugin`, `staticPlugin`, `proxyPlugin`, and `webhookPlugin`. Use `cors`, `csp`, `cron`, `health`, `llmsTxt`, `log`, `devMcp`, `authRateLimit`, `staticFiles`, `proxy`, and `webhook`.
- **Breaking:** `trpcPlugin()` and `openapiPlugin()`, which did nothing. Use `trpcHandler()` and `openapiHandlers()`.

### Fixed

- A route no longer hides another with the same shape and a different method: `GET /users/:id` and `DELETE /users/me` both work.
- `listen()` picks the same route as `app.fetch()`. With `/files/:id` and `/files/:name.json`, `/files/a.json` went to the first in production and the second in tests.
- `sse()` and `subscribe()` keep idle connections open. Bun closed them after about 10 seconds.
- A slow request that only reads the session no longer undoes changes made meanwhile, and `destroy()` signs the user out even if the handler then throws.
- `cron()`: `preventOverlap: false` works, skipped runs are counted, and an error in `onError` no longer stops the job.
- `SIGTERM` and `SIGINT` dispose database pools and plugins. The process exited without it. `cron()` stops its jobs and `log()` sends what its drains hold.
- A failed start is tried again on the next request. One failed connection made every later request fail until a restart.
- Errors in `.derive()`, in an `onError` hook, and from values JSON can't hold, such as a `BigInt`, reach `onError` and the client as a `500`.
- `staticFiles({ spa: true })` no longer hides routes, and `/.well-known/` routes work next to it.
- `staticFiles()` supports `If-Range`. Resuming a download after the file changed gave a damaged file.
- `idempotency()` renews its lock while the handler runs, so a slow payment isn't made twice.
- `etag()` keeps `Set-Cookie` on a `304`.
- The client and `invoke()` send lists, dates, forms, and binary data correctly, and keep the status of errors without a body.
- `subscribe()` in the client disconnects when you leave the loop, throws on an error status, and reads streams with CRLF line endings.
- `app.invoke({ ctx })` uses `ctx`, so `asUser()` works in tests.
- `captureEvents()` records errors and unmatched routes, `snapshotManifest()` notices changes in Valibot schemas, and `fuzzRoute()` passes healthy `GET` routes.
- OpenAPI: path parameters always have a schema, as the standard requires, bodies are marked as required, and a Zod date no longer removes the schema of the whole object.
- `hyper update` never installs an older version, which it did when the registry couldn't be reached.
- The startup message shows the installed version of core. It always said `1.0.0`.
- The docs described pinning versions in `hyper.json`, which never existed.
- An upload cut off by the size limit no longer prints an unhandled error.
- `ctx.cookies()` works when destructured.
- CORS headers are sent on errors and `404`, so browsers can read them.
- `sse()`, `stream()`, and `subscribe()` stop the source when the client disconnects, and wait for slow clients instead of buffering without limit. If the source fails, what it sent before that still arrives.
- `compress()` respects `q=0`, and leaves event streams, `206`, and `no-transform` responses alone.
- `cache()` no longer stores a `206`, which gave later callers part of a file. `If-None-Match` lists work.
- `idempotency()` replays binary responses intact.
- `fileDrain()` appends. Each event overwrote the file.
- `log()` writes dates, errors, URLs, and maps instead of `{}`, and an object that contains itself no longer fails the request.
- `wrapBunSql()` supports `sql.begin()`, `sql({ ... })`, `.values()`, `sql.unsafe()`, and nested fragments, which all failed.
- `wrapAiModel()` reports token counts from AI SDK 5 and later, and from streams.
- The SQLite stores create their folder, so the documented `./.hyper/` paths work in a new project, and wait for other processes instead of failing. Expired sessions and idempotency keys are removed.
- `proxy()` can forward a `POST` from a handler with `forward(req, body)`. It returned `502`.
- `cron()`: `MON-SUN` and `5-7` are accepted, jobs inside a daylight saving change run once, and the day after one isn't skipped.
- `createCircuitBreaker().execute()` counts a `5xx` response as a failure, and a probe that never finishes no longer blocks the circuit forever.
- `msgpack()` matches JSON for dates and `undefined`, passes streams and files through, and decodes 32-bit floats and 64-bit integers.
- `timing()` accepts descriptions outside ASCII, which failed the request. `etag()` leaves `206` alone.
- A session created and destroyed in the same request isn't saved.

### Security

- **`webhook({ path })` checks encoded paths.** With a route like `/hooks/:name`, `/hooks/%73tripe` reached the handler without a signature check. **Breaking:** a `path` with `:` or `*` throws at startup; it matched nothing, so payloads went unverified.
- **`ipFilter()` refuses incomplete ranges.** `10.0.0.0/` matched every IPv4 address. **Breaking:** it throws at startup.

## [1.1.0] - 2026-12-22

This release fixes several security problems, and some fixes change behavior. Look for **Breaking** below before updating. Components already in your project change only when you run `hyper update`.

### Added

- `hyper build --smol` bakes Bun's smaller GC heap into the binary. It lowers RSS for services with a small live heap, but slows allocation-heavy apps.
- `memoryCache({ maxEntries, maxBytes })` options.
- `valibotConverter` now emits length and range limits, formats, patterns, defaults, titles, descriptions, and examples, and supports strict objects, records, tuples, variants, and intersections.
- Components have display names, such as "JWT auth" for `auth-jwt`, shown in `hyper add`, `hyper list`, `hyper init`, and the docs. Search matches them too. Import paths and `hyper add auth-jwt` are unchanged. The name is set with `hyper.title` in the component's `package.json`.
- `clientIp()` in core, and `trustedProxies` / `trustedHeader` options on `rateLimit()`, `authRateLimit()`, and `ipFilter()` for apps behind a proxy.
- `hyper security --check` warns about MCP tools that change data without auth.
- MCP tools and generated clients get their inputs from the route's schemas. `mcpServer()` takes `converters` for validators without JSON Schema support, such as Valibot, and `allowedOrigins`.
- Generated clients accept a function for `headers`, evaluated per request.
- `SECURITY.md`, and a check that the examples in the docs compile.

### Changed

- Components are named after what they do, without the `Plugin` suffix: `cors()`, `csp()`, `cron()`, `health()`, `llmsTxt()`, `log()`, `devMcp()`, `authRateLimit()`, `staticFiles()`, `proxy({ prefix })`, and `webhook({ path })`. The old names still work and are marked deprecated.
- Docs and the `ai`, `todo`, and `workspace-api` examples use Valibot instead of Zod. Every Standard Schema validator still works, and the Zod and ArkType converters are unchanged.
- `memoryCache()` is now an LRU bounded to 10,000 entries and 64 MiB by default. It was unbounded.
- Async handlers with a request timeout allocate less and resolve one microtask earlier.
- Compiled binaries are about 5 MB smaller and idle about 2 MB lower: core no longer blocks `bun compile --trim` from removing `eval`, the interpreter, and `node:crypto`.
- **Breaking:** `hyper client` writes `client.js` instead of `client.ts`. Unnamed routes get names like `getUsersById`, two routes with the same name are an error, and responses are `unknown` until you name their type: `api.users.get<User>()`.
- **Breaking:** paths match exactly, so `/users/` no longer reaches `/users`.
- **Breaking:** app middleware always runs before route middleware.
- **Breaking:** `hyper mcp` listens on localhost. Pass `--host` to accept other connections.
- `Vary: Origin` is sent on every CORS response unless any origin is allowed.
- The Scalar and Swagger UI scripts are pinned to exact versions.

### Deprecated

- `corsPlugin`, `cspPlugin`, `cronPlugin`, `healthPlugin`, `llmsTxtPlugin`, `hyperLog`, `devMcpPlugin`, `authRateLimitPlugin`, `staticPlugin`, `proxyPlugin`, and `webhookPlugin`. Use the new names above.
- `trpcPlugin()` and `openapiPlugin()`. Neither ever did anything, although the docs said they mounted endpoints. Use `trpcHandler()` and `openapiHandlers()`.

### Security

- **Requests no longer share `ctx`.** Without `.derive()`, every request used the same context object, so concurrent requests could read each other's `ctx.user`, `ctx.session`, and other values set by middleware or plugins, and later requests could read values left by earlier ones. This affects 0.1.0 through 1.0.1. Update with `hyper update core`.
- **`authJwtPlugin()` now requires a valid token.** It only added the `route.auth()` helper, although the docs said it protected the whole app. Routes that should stay public, such as login, need `meta: { auth: false }`. `authJwt()` was not affected.
- **Static text routes run middleware and hooks.** `.get("/path", "text")` skipped them, including auth. **Breaking:** with an auth plugin installed, public ones such as `/health` need `meta: { auth: false }`.
- **Unexpected errors return a generic 500.** Their message was sent to the client. **Breaking:** throw a `HyperError` for messages clients should see. The original error is logged.
- **Rate limits and IP filters use the socket address.** They read headers a client can set (`X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP`), so a limit or block could be avoided by changing one. **Breaking:** set `trustedProxies` or `trustedHeader` behind a proxy. `proxy()` also drops incoming `X-Forwarded-*` headers unless `trustForwardedHeaders` is set.
- **`cache()` no longer shares responses between signed-in users.** **Breaking:** requests with credentials skip the cache unless `key` is set.
- **Idempotency keys belong to a caller and URL.** Two users sending the same key and body to the same path shared one response. **Breaking:** reusing a key with a different body returns 422. Cookies are no longer replayed.
- **`authJwt({ loadUser })` rejects the request when no user is found.** **Breaking:** it ran the handler with no user.
- **`devMcp()` checks the socket address**, and refuses requests from web pages. It trusted the `Host` and `X-Forwarded-For` headers, which a remote client can set. Credentials in recorded requests are masked.
- **MCP calls carry the caller's headers and IP**, so route auth and rate limits apply. Requests from unknown web origins, and bodies that aren't JSON, are refused.
- **`health()` hides failure details** unless `exposeErrors` is set. **Breaking:** it defaulted to showing them.
- `apiKey()` and `basicAuth()` refuse to start with empty credentials.
- Body limits apply to multipart and binary bodies, webhook payloads (`maxBytes`), and MessagePack nesting.
- tRPC and Effect handlers no longer send internal error messages.
- `hyper add` refuses files that would be written outside the project.
- Updated dependencies with known vulnerabilities. `bun.lock` is now committed, and CI runs `bun audit`.

### Fixed

- Validation errors report field names for validators that use `{ key }` path segments, such as Valibot. The path was `"[object Object]"`.
- Environment errors no longer contain the rejected value. With Valibot or ArkType, an invalid `DATABASE_URL` could appear in logs and in the HTTP 500 body.
- `hyper openapi` now uses the project's installed `openapi-valibot`, `openapi-zod`, or `openapi-arktype` converter. Schemas without Standard JSON Schema support were written as a plain `{ "type": "object" }`.
- `trpcHandler()` and `trpcToHyper()` work with tRPC v11 routers. Every call returned HTTP 500. tRPC error codes now map to their HTTP status.
- The `production` template's CORS, `/healthz` probes, and logging now work, as does logging in the `ai` template. The plugins were registered on a mounted sub-app, where their hooks don't run. Existing projects need to move those `.use()` calls to the exported app.
- `wrapDrizzle()` keeps the client's other methods. `db.select()` and the rest were `undefined` on the wrapped client.
- Corrected docs and README examples that used options, methods, or imports that don't exist.
- `memoryLimiter()`, `memorySessions()`, and the idempotency `memoryStore()` now reclaim expired keys that are never read again. They previously grew for the life of the process.
- `circuitBreaker()` no longer opens on thrown 4xx errors.
- A missing path parameter in `invoke()` is a 400 instead of a 500.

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
