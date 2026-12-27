<p align="center">
  <a href="https://hyperjs.ai">
    <img src="./.github/hero.png" alt="Hyper — Build high-performance APIs with code you own." width="100%" />
  </a>
</p>

<h1 align="center">Hyper</h1>

<p align="center">
  <strong>Build high-performance APIs with code you own.</strong><br />
  A <a href="https://bun.sh">Bun</a>-native TypeScript framework.<br />
  Add only the components you need, customize the source, and compile your API to a native binary.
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
  <a href="./CONTRIBUTING.md">Contributing</a> ·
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

Hyper compiles routes onto native `Bun.serve({ routes })` tables, supports HTTP/3, and compiles to standalone binaries via `bun compile` (`hyper build`).

Measured 2026-12-27: median of 3 shuffled trials × 3 s (with 6 s CPU cooldown between frameworks and 2 s between scenarios) on an Apple M4 with Bun 1.5.0, 1 server worker, and 64 concurrent connections ([data](./apps/website/lib/benchmark-data.json), [runner](./tools/bench-techempower.ts)). Plaintext uses 16× HTTP/1.1 pipelining; JSON, Params + query, and JSON POST are non-pipelined. Elysia v2 RC is compiled with its official `elysia/plugin/aot/bun` plugin:

| Framework    | Runtime |     Plaintext |          JSON |     JSON POST | Params + POST avg |   Memory |
| ------------ | ------- | ------------: | ------------: | ------------: | ----------------: | -------: |
| **Hyper**    | Bun AOT | 510,677 req/s | 316,555 req/s | 218,252 req/s |     255,892 req/s |  31.0 MB |
| Elysia v2 RC | Bun AOT | 504,470 req/s | 317,466 req/s | 221,472 req/s |     255,069 req/s |  38.3 MB |
| Elysia       | Bun AOT | 436,795 req/s | 306,595 req/s | 190,629 req/s |     228,119 req/s |  40.2 MB |
| Hono         | Bun AOT | 419,114 req/s | 282,695 req/s | 201,549 req/s |     227,397 req/s |  32.4 MB |
| h3           | Bun AOT | 396,792 req/s | 276,490 req/s | 202,650 req/s |     228,305 req/s |  31.5 MB |
| Fastify      | Node 26 | 319,680 req/s | 180,629 req/s | 123,377 req/s |     148,883 req/s | 129.0 MB |
| Gin          | Go      | 219,110 req/s | 162,980 req/s | 132,182 req/s |     143,633 req/s |  21.4 MB |
| Express      | Node 26 | 178,618 req/s | 106,316 req/s |  79,309 req/s |      88,387 req/s | 124.9 MB |

## What it includes

- **Bun-native HTTP & WebSockets:** compiles routes onto `Bun.serve({ routes })` and `Bun.serve({ websocket })` with precompressed static assets (`.zst`/`.br`/`.gz`) and Redis/SQLite stores.
- **Standard Schema validation:** validate `params`, `query`, `headers`, JSON `body`, WebSocket messages, and responses with Valibot, Zod, ArkType, or any Standard Schema v1 library.
- **One route table, multiple outputs:** generate OpenAPI 3.1/3.2 specs, typed RPC clients, OpenTelemetry spans, and MCP servers from the same route definitions.
- **Copy-in components:** install any of the 54 registry components as editable TypeScript in `src/hyper/` via `hyper add`, inspect diffs with `hyper diff`, and pull updates with `hyper update`.
- **Safe defaults:** always-on body-boundary guards (1 MB body cap, JSON nesting depth cap, prototype-pollution guard, `server` header stripping, CSWSH `Origin` checks on WebSockets), opt-in hardened preset (`STRICT_SECURITY` for response security headers, HSTS, method-override rejection, and 30 s handler timeout), and static audits via `hyper security --check`.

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

## Sponsors

Hyper is MIT-licensed and made possible by the people and companies supporting it. [Become a sponsor →](https://github.com/sponsors/pontusab)

<h3 align="center">Platinum Sponsors</h3>

<p align="center">
  <a href="https://trycomp.ai?ref=hyper">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./.github/sponsors/trycomp-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./.github/sponsors/trycomp-light.svg" />
      <img src="./.github/sponsors/trycomp-light.svg" alt="Comp AI — AI compliance automation for SOC 2, ISO 27001 & HIPAA" height="40" />
    </picture>
  </a>
</p>

<h3 align="center">Silver Sponsors</h3>

<p align="center">
  <a href="https://www.context.dev?ref=hyper">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./.github/sponsors/context-dev-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./.github/sponsors/context-dev-light.svg" />
      <img src="./.github/sponsors/context-dev-light.svg" alt="Context.dev — Search & scrape infrastructure for AI products and agents" height="28" />
    </picture>
  </a>
</p>

## Contributing

Hyper is **focused exclusively on Bun** right now — we are not accepting PRs for other runtimes or host-specific adapters (Cloudflare Workers, Node.js, Deno, etc.) while the Bun-native core is settling. Once core APIs and component contracts stabilize, we plan to support a standard runtime adapter interface.

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) before opening a pull request.

## Security

See [`SECURITY.md`](./SECURITY.md) for supported versions and private vulnerability reporting.

## License

MIT
