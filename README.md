<p align="center">
  <a href="https://hyperjs.ai">
    <img src="./.github/hero.png" alt="Hyper — Ship insanely fast APIs." width="100%" />
  </a>
</p>

<p align="center">
  <strong>Fast, secure-by-default, AI-native API framework for <a href="https://bun.sh">Bun</a>.</strong>
</p>

<p align="center">
  <a href="https://hyperjs.ai">Website</a> ·
  <a href="https://hyperjs.ai/docs">Docs</a> ·
  <a href="https://hyperjs.ai/docs/quick-start">Quick Start</a> ·
  <a href="https://hyperjs.ai/docs/packages">Packages</a> ·
  <a href="./apps/examples">Examples</a> ·
  <a href="https://github.com/sponsors/pontusab">Sponsor</a>
</p>

---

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

- **Own the code** — Components install as editable source into `src/hyper/` via `hyper add`, not locked in `node_modules`.
- **Built for Bun** — Native `Bun.serve` static routes, zero-alloc hot paths, and single-binary AOT builds.
- **Secure by default** — Production HSTS, body limits, prototype-pollution guards, and timeouts out of the box, with CSRF and auth rate limiting one component away.
- **AI- & spec-native** — Every route projects to OpenAPI 3.2, a typed RPC client, OpenTelemetry, and MCP — plus opt-in [Effect v4](https://hyperjs.ai/docs/packages/effect).

## Packages

Install any component directly into your repo with `hyper add <name>`:

- [`@hyper/core`](https://hyperjs.ai/docs/packages/core) — Bun-native router, Standard Schema validation, typed context, and security defaults
- [`@hyper/effect`](https://hyperjs.ai/docs/packages/effect) — Idiomatic Effect v4 integration (`function*` handlers, `effectProvide`, bottom-up DI & errors)
- [`@hyper/openapi`](https://hyperjs.ai/docs/packages/openapi) — OpenAPI 3.1/3.2 generation & Swagger UI with Standard JSON Schema v1
- [`@hyper/mcp`](https://hyperjs.ai/docs/packages/mcp) — Expose routes as an MCP `2025-11-25` server
- [`@hyper/client`](https://hyperjs.ai/docs/packages/client) — End-to-end typed RPC client codegen
- [`@hyper/auth-jwt`](https://hyperjs.ai/docs/packages/auth-jwt) & [`@hyper/session`](https://hyperjs.ai/docs/packages/session) — JWT auth, signed cookie sessions, and CSRF protection
- [`@hyper/rate-limit`](https://hyperjs.ai/docs/packages/rate-limit) & [`@hyper/idempotency`](https://hyperjs.ai/docs/packages/idempotency) — Per-route rate limiting and idempotent mutations
- [`@hyper/log`](https://hyperjs.ai/docs/packages/log) & [`@hyper/otel`](https://hyperjs.ai/docs/packages/otel) — Wide-event structured logging and OpenTelemetry tracing
- [`@hyper/testing`](https://hyperjs.ai/docs/packages/testing) — In-process test runner, contract assertions, and fuzzing

[Browse all 38 packages →](https://hyperjs.ai/docs/packages)

## Documentation & Examples

Read the full guides and CLI reference at **[hyperjs.ai/docs](https://hyperjs.ai/docs)**.

Explore runnable apps in [`apps/examples/`](./apps/examples) — [`workspace-api`](./apps/examples/workspace-api) (full production API), [`effect`](./apps/examples/effect) (Effect v4), [`todo`](./apps/examples/todo), and [`ai`](./apps/examples/ai).

## License

MIT
