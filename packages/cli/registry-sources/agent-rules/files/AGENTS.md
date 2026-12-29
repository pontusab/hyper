# AGENTS.md

Guidance for AI coding agents working in this repository.

This project uses [Hyper](https://hyperjs.ai), a TypeScript API framework built on Web Standards with native speed on Bun, Node.js, and Cloudflare Workers. Framework components live directly in this repository under `src/hyper/<component>/` and are managed with the `hyper` CLI.

## Quick orientation

- `src/app.ts` — entrypoint; default-exports a `Hyper` instance (`export default new Hyper()...`). Bun auto-serves default exports without `.listen()`.
- `src/hyper/core/` — framework runtime, imported as `@hyper/core`.
- `src/hyper/<component>/` — installed components (`cors`, `auth-jwt`, `static`, `timing`, `webhook`, `health`, `cron`, etc.), imported as `@hyper/<component>`.
- `hyper.config.json` — registry configuration (`url`, `baseDir`, `alias`).
- `hyper.lock.json` — pinned component versions and per-file checksums.

## Coding conventions

1. Import Hyper modules from `@hyper/<component>` (never `@usehyper/<component>`).
2. Always return responses through `@hyper/core` helpers (`ok`, `created`, `accepted`, `noContent`, `badRequest`, `unauthorized`, `forbidden`, `notFound`, `conflict`, `unprocessable`, `tooManyRequests`, `redirect`, `html`, `text`, `sse`, `stream`, `file`).
3. Always validate route `params`, `query`, `body`, and `headers` with a Standard Schema library (`valibot`, `zod`, `arktype`) so routes project automatically to OpenAPI, MCP, `llms.txt`, and typed clients. Prefer `valibot` in new projects, and pass `converters: [valibotConverter]` from `@hyper/openapi-valibot` to `openapiHandlers`.
4. Attach shared services via `.decorate()` and augment `AppContext` via `declare module "@hyper/core" { interface AppContext { ... } }`.
5. Keep request-boundary security defaults (body limits, prototype-pollution guards, JSON depth limits, and `server` header stripping) enabled; opt into `STRICT_SECURITY` for security response headers, HSTS, method-override rejection, and 30 s timeouts when appropriate.
6. Use `.ts` extensions on relative imports (`from "./routes/users.ts"`).
7. Prefer the chain API (`new Hyper().get(...)`) for top-level apps and `route.<verb>()` for modular route files.

## Examples

App entrypoint. `.use()` accepts plugins, route middleware, routes, and other `Hyper` instances, with an optional path prefix:

```ts
import { Hyper, ok } from "@hyper/core"
import { cors } from "@hyper/cors"
import * as v from "valibot"
import { db } from "./db.ts"
import { getUser } from "./routes/users.ts"

declare module "@hyper/core" {
  interface AppContext {
    readonly db: typeof db
  }
}

const NewUser = v.object({ name: v.string(), email: v.pipe(v.string(), v.email()) })

export default new Hyper()
  .decorate(() => ({ db }))
  .use(cors({ origin: ["https://example.com"] }))
  .get("/health", "ok")
  .post("/users", { body: NewUser }, ({ body }) => ok({ id: crypto.randomUUID(), ...body }))
  .use(getUser)
```

Reusable route module:

```ts
import { notFound, ok, route } from "@hyper/core"
import * as v from "valibot"

export const getUser = route
  .get("/users/:id")
  .params(v.object({ id: v.string() }))
  .handle(async ({ params, ctx }) => {
    const user = await ctx.db.users.get(params.id)
    return user ? ok(user) : notFound({ code: "user_not_found" })
  })
```

Typed error:

```ts
throw createError({ status: 409, code: "duplicate_email", message: "Email already in use" })
```

Test, without opening a socket (or use standalone `invoke(app, ...)` and `testApp(app, ...)` from `@hyper/core` for ctx/env/decorator overrides):

```ts
import { expect, test } from "bun:test"
import app from "../src/app.ts"

test("GET /health", async () => {
  const res = await app.fetch(new Request("http://localhost/health"))
  expect(res.status).toBe(200)
})
```

## Security

- Protect routes with auth middleware on the app, and open public ones with `meta: { auth: false }`. Tools exposed over MCP need auth too.
- Mark login, reset, and token routes `meta: { authEndpoint: true }` and add `authRateLimit()`.
- Check that the caller may access the record, not only that they are signed in.
- Throw `createError()` for messages the client should see. Never put a caught error's message in a response.
- Don't read `X-Forwarded-For` directly. Use `clientIp()` from `@hyper/core`, and set `trustedProxies` only to the number of proxies in front of the app.
- Keep secrets in validated env, never in code, logs, or responses.
- Run `hyper security --check` after changing routes, auth, or plugins.

## Installing & managing components

Always use the `hyper` CLI instead of hand-writing component boilerplate:

```bash
hyper add cors rate-limit log evlog
hyper add auth-jwt oauth session api-key basic-auth webhook ip-filter
hyper add static cache compress etag timing circuit-breaker
hyper add health cron context-storage proxy
hyper add openapi openapi-valibot mcp dev-mcp llms-txt
hyper add connect trpc subscribe msgpack
hyper add react tanstack-query client
hyper diff <component>       # inspect local changes vs upstream
hyper update <component>     # pull upstream updates safely
hyper add --info <component> # inspect files, deps, and docs before adding
```

## Performance & optimization

- Run `hyper optimize` (or `hyper optimize --json`) after adding routes, middleware, or plugins to inspect exact `Bun.serve` route compilation tiers and code-level speedups. When `@hyper/dev-mcp` is mounted in dev, call the `analyze_performance` tool to combine compilation tiers with live observed latency.
- Apply `safety: "safe"` high-impact fixes first: eliminate synchronous blocking calls (`*Sync`), batch `await` inside loops (`Promise.all` / single query), overlap independent sequential `await`s, hoist `new RegExp` / `Intl.*` / schemas out of handlers, use `file()` / `Bun.file()`, move post-response side effects into `defer()`, use `.staticJson()` / static strings for constant responses, and keep probe routes outside rate-limit/auth middleware.
- Use flat arrow destructuring (`({ params }) => ...`, `({ body }) => ...`) on pure routes to stay on the zero-`RequestContext` native fast path, and use `.decorate()` (boot-time) instead of `.derive()` (per-request) for shared singletons.
- Never disable security defaults (`rejectProtoKeys`, `bodyLimitBytes`, `maxJsonDepth`, auth, CSRF, rate limits) or remove intentional `cors()`/`log()` plugins to chase synthetic speed.
- Verify improvements with `hyper optimize --bench --json` (add `.example()` inputs on parameterized/POST routes so `--bench` exercises them).

## Verification commands

Run these before finishing changes:

```bash
bun check        # TypeScript typecheck
bun test         # in-process route tests via app.fetch(new Request(...))
hyper routes     # inspect compiled route table
hyper optimize   # inspect route tiers and code-level speedups
```

## External documentation & MCP

- Full docs index for agents: `https://hyperjs.ai/llms.txt`
- Complete docs bundle: `https://hyperjs.ai/llms-full.txt`
- Any docs page as raw Markdown: `https://hyperjs.ai/docs/<slug>.md`
- Hosted registry MCP server: `https://hyperjs.ai/mcp`
