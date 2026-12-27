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

See [hyperjs.ai/docs/benchmarks](https://hyperjs.ai/docs/benchmarks) for full throughput, latency, memory, and bundle size comparisons (raw data in [`apps/website/lib/benchmark-data.json`](./apps/website/lib/benchmark-data.json), reproducible runner in [`tools/bench-techempower.ts`](./tools/bench-techempower.ts)).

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
