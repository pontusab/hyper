# Getting started

This walks you from zero to a running Hyper app with one route, one test, and
a baseline bench run.

## Requirements

- Bun 1.5.0 or newer (includes native `bun check`, `bun lint`, `bun fmt`, and `bun compile`). Install from [bun.sh](https://bun.sh).

## Scaffold a new app

```bash
bun create hyper my-app
cd my-app
bun run dev
```

`bun create hyper` installs dependencies. `bun run dev` runs the entry
file under `bun --hot` with built-in type-checking via `bun --check`.
Curl the default health route:

```bash
curl http://localhost:3000/health
```

## Your first route

Add a validator with `bun add valibot`, then open `src/app.ts`:

```ts
import { Hyper, ok } from "@hyper/core"
import * as v from "valibot"

export default new Hyper().post("/users", { body: v.object({ name: v.string() }) }, ({ body }) =>
  ok({ id: crypto.randomUUID(), name: body.name }),
)
```

Save the file. `bun --hot` serves the default export directly (defaulting to
`PORT ?? 3000`) and reloads in place via `server.reload`, so open
connections stay up. Importing `src/app.ts` inside tests or CLI commands
never binds a socket — `.fetch()` and `.build()` work in-process.

## Multi-file apps

Hyper sub-apps compose through a single polymorphic `.use()`:

```ts
// src/routes/users.ts
import { Hyper, ok } from "@hyper/core"
export default new Hyper({ prefix: "/users" })
  .get("/", () => ok([{ id: 1 }]))
  .get("/:id", ({ params }) => ok({ id: params.id }))
```

```ts
// src/app.ts
import { Hyper } from "@hyper/core"
import users from "./routes/users.ts"

export default new Hyper().use(users) // routes land at /users/*
// .use("/v1", users) // re-prefix → /v1/users/*
```

The same `.use()` accepts plugins, middleware, raw `Route` values,
arrays of routes, `GroupBuilder`s, and ESM namespace objects
(`import * as users from "./routes/users"`).

## Your first test

Create `src/__tests__/users.test.ts`:

```ts
import { expect, test } from "bun:test"
import { assertResponse, call } from "@hyper/testing"
import api from "../app.ts"

test("POST /users returns an id", async () => {
  const res = await call(api, "POST", "/users", { json: { name: "Ada" } })
  await assertResponse(res).hasJson({ name: "Ada" })
})
```

Run it:

```bash
bun test
```

## Benchmark it

```bash
hyper bench --path /users --method POST --n 5000
```

Or sweep every route in one go:

```bash
hyper bench --tests --p50 250 --p95 800
```

Use `--p50`/`--p95` as CI gates. Exits non-zero on miss.

## Audit your security posture

```bash
hyper security --check
```

Checks disabled security guards, `STRICT_SECURITY` headers/timeouts, auth rate-limiting, CSRF coverage on
cookie-authenticated mutating routes, and MCP tools that change data without
auth. `--json` for machine-readable output.

## Emit a typed client

```bash
hyper client ./client-out
```

This writes `client.js` (runtime) + `client.d.ts` (types) based on your
registered routes. Opt into tagged-union error handling with
`--result-types`:

```bash
hyper client ./client-out --result-types
```

## Next steps

- [Testing guide](testing.md)
- [Secure-by-default reference](security/defaults.md)
- [Recipes](recipes/) for ORMs, tRPC, sessions, JWT, and OTel.
