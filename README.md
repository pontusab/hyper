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
  <a href="./apps/examples">Examples</a>
</p>

---

```bash
bun create hyper my-app
cd my-app && bun run dev
```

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

- **Own the code** — Components install as editable source into `src/hyper/` via `hyper add`, not locked in `node_modules`.
- **Built for Bun** — Native `Bun.serve` static routes, zero-alloc hot paths, and single-binary AOT builds.
- **Secure by default** — Production HSTS, body limits, prototype-pollution guards, timeouts, CSRF, and auth rate-limiting out of the box.
- **AI- & spec-native** — Every route projects to OpenAPI 3.2, a typed RPC client, OpenTelemetry, and MCP — plus opt-in [Effect v4](https://hyperjs.ai/docs/packages/effect).

## Documentation & Examples

Read the full guides, CLI reference, and 38-package catalog at **[hyperjs.ai/docs](https://hyperjs.ai/docs)**.

Explore runnable apps in [`apps/examples/`](./apps/examples) — [`workspace-api`](./apps/examples/workspace-api) (full production API), [`effect`](./apps/examples/effect) (Effect v4), [`todo`](./apps/examples/todo), and [`ai`](./apps/examples/ai).

## License

MIT
