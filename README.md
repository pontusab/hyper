<p align="center">
  <a href="https://hyperjs.ai">
    <img src="./.github/hero.png" alt="Hyper — High-performance TypeScript API framework for Bun" width="100%" />
  </a>
</p>

<h1 align="center">Hyper</h1>

<p align="center">
  <strong>High-performance TypeScript API framework built for <a href="https://bun.sh">Bun</a>.</strong>
</p>

<p align="center">
  <a href="https://github.com/pontusab/hyper/actions/workflows/ci.yml"><img src="https://github.com/pontusab/hyper/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://www.npmjs.com/package/@usehyper/cli"><img src="https://img.shields.io/npm/v/@usehyper/cli?label=npm" alt="npm version" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/Bun-%3E%3D1.5-black?logo=bun" alt="Bun >= 1.5" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="https://hyperjs.ai">Website</a> ·
  <a href="https://hyperjs.ai/docs">Docs</a> ·
  <a href="https://hyperjs.ai/docs/quick-start">Quick Start</a> ·
  <a href="https://hyperjs.ai/docs/packages">Packages</a> ·
  <a href="./apps/examples">Examples</a> ·
  <a href="./CHANGELOG.md">Changelog</a> ·
  <a href="./SECURITY.md">Security</a> ·
  <a href="https://github.com/sponsors/pontusab">Sponsor</a>
</p>

---

## Quick Start

```bash
bun create hyper my-app
cd my-app && bun run dev
```

```ts
import { Hyper, ok } from "@hyper/core"
import * as v from "valibot"

const CreateUser = v.object({
  name: v.string(),
  email: v.pipe(v.string(), v.email()),
})

export default new Hyper()
  .get("/health", "OK")
  .post("/users", { body: CreateUser }, ({ body }) => ok({ id: crypto.randomUUID(), ...body }))
  .listen(3000)
```

## Performance

Hyper compiles routes directly onto native `Bun.serve` static route tables with zero-allocation hot paths, HTTP/3 support, and single-binary AOT builds (`hyper build`).

Single worker, 64 concurrent connections, Apple M4, Bun 1.5.0 ([source](./apps/website/lib/benchmark-data.json), [runner](./tools/bench-techempower.ts)). Hyper runs in minimal mode (response headers, method-override check, HSTS, and timeout disabled to match frameworks without built-in security headers):

| Framework    | Runtime |         Plaintext |              JSON |         JSON POST | Params + POST avg |   Memory |
| ------------ | ------- | ----------------: | ----------------: | ----------------: | ----------------: | -------: |
| **Hyper**    | Bun AOT | **511,875 req/s** | **310,063 req/s** | **215,484 req/s** | **249,492 req/s** |    32 MB |
| Hono         | Bun AOT |     406,430 req/s |     246,826 req/s |     186,647 req/s |     206,116 req/s |  30.7 MB |
| Elysia v2 RC | Bun AOT |     402,964 req/s |     265,057 req/s |     163,083 req/s |     196,350 req/s |  34.8 MB |
| Elysia       | Bun AOT |     385,145 req/s |     253,445 req/s |     175,366 req/s |     206,331 req/s |  38.5 MB |
| h3           | Bun AOT |     386,745 req/s |     233,551 req/s |     180,500 req/s |     199,811 req/s |  30.1 MB |
| Fastify      | Node 26 |     234,200 req/s |     163,987 req/s |     119,629 req/s |     141,790 req/s | 131.7 MB |
| Gin          | Go      |     214,747 req/s |     155,839 req/s |     124,978 req/s |     134,931 req/s |  21.4 MB |
| Express      | Node 26 |     171,007 req/s |     107,302 req/s |      73,374 req/s |      86,055 req/s | 129.1 MB |

## Why Hyper?

- **Built for Bun speed** — Native `Bun.serve` route dispatch, zero-alloc hot paths, precompressed static assets (`.zst`/`.br`/`.gz`), built-in Redis/SQLite stores, and single-binary AOT builds.
- **Type-safe APIs with Standard Schema** — Validate params, query, headers, JSON bodies, and responses with **Valibot**, **Zod**, **ArkType**, or any Standard Schema v1 library.
- **OpenAPI, typed RPC, and MCP from one route table** — Generate OpenAPI 3.1/3.2 specs, end-to-end typed RPC clients, OpenTelemetry traces, and MCP servers directly from your routes.
- **Own the code** — Install any of the 46 components as editable TypeScript source in `src/hyper/` via `hyper add`, inspect diffs with `hyper diff`, and update cleanly with `hyper update`.
- **Secure by default** — Production HSTS & security headers, JSON nesting depth caps, strict body limits, prototype-pollution guards, and automated checks via `hyper security --check`.

## Packages

Install any component directly into your repo with `hyper add <name>`:

- [`@hyper/core`](https://hyperjs.ai/docs/packages/core) — Bun-native HTTP router, Standard Schema validation (Valibot, Zod, ArkType), typed context, and security defaults
- [`@hyper/openapi`](https://hyperjs.ai/docs/packages/openapi) — OpenAPI 3.1/3.2 generation & Swagger UI with Standard JSON Schema v1
- [`@hyper/client`](https://hyperjs.ai/docs/packages/client) — End-to-end typed RPC client codegen
- [`@hyper/auth-jwt`](https://hyperjs.ai/docs/packages/auth-jwt) & [`@hyper/session`](https://hyperjs.ai/docs/packages/session) — Asymmetric JWKS/JWT auth, signed cookie sessions, and CSRF protection
- [`@hyper/rate-limit`](https://hyperjs.ai/docs/packages/rate-limit) & [`@hyper/idempotency`](https://hyperjs.ai/docs/packages/idempotency) — Per-route rate limiting and idempotent mutations (Redis, SQLite, memory)
- [`@hyper/log`](https://hyperjs.ai/docs/packages/log) & [`@hyper/otel`](https://hyperjs.ai/docs/packages/otel) — Wide-event structured logging and OpenTelemetry tracing
- [Integrations](https://hyperjs.ai/docs/integrations) — Better Auth, Clerk, Stripe, Polar, Sentry, PostHog, OpenFeature flags, and verified webhooks, each installed on its own
- [`@hyper/mcp`](https://hyperjs.ai/docs/packages/mcp) — Expose typed API routes as an MCP `2025-11-25` server
- [`@hyper/effect`](https://hyperjs.ai/docs/packages/effect) — Idiomatic Effect v4 integration (`function*` handlers, `effectProvide`, typed DI & errors)
- [`@hyper/testing`](https://hyperjs.ai/docs/packages/testing) — In-process test runner, contract assertions, and route fuzzing

[Browse all packages →](https://hyperjs.ai/docs/packages)

## Documentation & Examples

Read the full guides, benchmarks, and CLI reference at **[hyperjs.ai/docs](https://hyperjs.ai/docs)**.

Explore runnable apps in [`apps/examples/`](./apps/examples) — [`workspace-api`](./apps/examples/workspace-api) (full production API), [`todo`](./apps/examples/todo), [`effect`](./apps/examples/effect), and [`ai`](./apps/examples/ai).

## Security

See [`SECURITY.md`](./SECURITY.md) for supported versions and private vulnerability reporting.

## License

MIT
