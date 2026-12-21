<p align="center">
  <a href="https://hyperjs.ai">
    <img src="./.github/hero.png" alt="Hyper — Ship insanely fast APIs." width="100%" />
  </a>
</p>

<p align="center">
  <a href="https://hyperjs.ai/docs"><strong>Documentation</strong></a> ·
  <a href="https://hyperjs.ai/docs/quick-start">Quick Start</a> ·
  <a href="https://hyperjs.ai/docs/packages">Packages</a> ·
  <a href="https://hyperjs.ai/docs/cli">CLI</a> ·
  <a href="#examples">Examples</a>
</p>

# Hyper

Fast, secure-by-default, AI-native API framework for [Bun](https://bun.sh). Components install into your repo via a source registry (`src/hyper/`) so you own and edit the framework code directly — no runtime `@usehyper/*` dependencies.

```bash
bun create hyper my-app
cd my-app && bun run dev
```

## Quick example

```ts
import { Hyper, ok } from "@hyper/core"
import { z } from "zod"

export default new Hyper()
  .get("/health", "OK")
  .post("/users", { body: z.object({ name: z.string(), email: z.email() }) }, ({ body }) =>
    ok({ id: crypto.randomUUID(), ...body }),
  )
  .listen(3000)
```

## Highlights

- **Owned source via registry** — `hyper add <component>` copies source into `src/hyper/` with deterministic `hyper diff` / `hyper update` upgrades.
- **Bun-native hot paths** — Zero-alloc static routes on `Bun.serve`, lazy request parsing, `Bun.CookieMap`, `Bun.password`, and AOT native binaries via `hyper build`.
- **Secure by default** — Production HSTS, method-override rejection, 1MB body cap, prototype-pollution guards, per-route timeouts, CSRF double-submit, auth rate-limiting, and `hyper security --check`.
- **Spec- & AI-native** — Project every route to OpenAPI 3.1/3.2 (with Standard JSON Schema v1 auto-detection), a typed RPC client, OpenTelemetry spans, and an MCP `2025-11-25` server.
- **First-class Effect v4** — Optional [`@hyper/effect`](https://hyperjs.ai/docs/packages/effect) plugin with direct `function*` handlers, zero-generic `effectProvide`, bottom-up service/error inference, and abort-driven fiber interruption.

## Documentation

Read the full guides and API reference at **[hyperjs.ai/docs](https://hyperjs.ai/docs)**:

- [Quick Start](https://hyperjs.ai/docs/quick-start) & [CLI](https://hyperjs.ai/docs/cli)
- [Routing](https://hyperjs.ai/docs/routing), [Context & Responses](https://hyperjs.ai/docs/context), [Validation](https://hyperjs.ai/docs/validation), [Middleware](https://hyperjs.ai/docs/middleware), and [Error Handling](https://hyperjs.ai/docs/errors)
- [Security Defaults](https://hyperjs.ai/docs/security), [Testing](https://hyperjs.ai/docs/testing), and [Build & Deploy](https://hyperjs.ai/docs/deploy)
- [OpenAPI](https://hyperjs.ai/docs/openapi), [Typed Client](https://hyperjs.ai/docs/client), [MCP](https://hyperjs.ai/docs/mcp), [Auth & Sessions](https://hyperjs.ai/docs/auth), [Databases](https://hyperjs.ai/docs/databases), and [Registry](https://hyperjs.ai/docs/registry)
- [All 38 Packages](https://hyperjs.ai/docs/packages) (including [`@hyper/effect`](https://hyperjs.ai/docs/packages/effect), [`@hyper/otel`](https://hyperjs.ai/docs/packages/otel), and [`@hyper/mcp`](https://hyperjs.ai/docs/packages/mcp))

AI assistants can also discover the component registry over MCP at [`https://hyperjs.ai/mcp`](https://hyperjs.ai/mcp).

## Examples

Runnable apps in [`apps/examples/`](./apps/examples):

- [`workspace-api`](./apps/examples/workspace-api) — Production multi-tenant API (JWT auth, RBAC, SQLite, Zod, idempotency, rate limiting, SSE, OpenAPI, health probes)
- [`effect`](./apps/examples/effect) — Idiomatic Effect v4 Task API (`function*` handlers, `effectProvide`, bottom-up `.provide()`, `.catchTags()`, live SSE, OpenAPI 3.2, `.withLayer()` tests)
- [`todo`](./apps/examples/todo) — Minimal CRUD API
- [`ai`](./apps/examples/ai) — Streaming AI endpoints

## License

MIT — see [CHANGELOG.md](CHANGELOG.md) for releases.
