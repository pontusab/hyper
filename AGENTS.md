# Working on Hyper

Hyper's components are copied into other people's projects, so an insecure default ships to all of them.

## Security

- Defaults are the safe choice. Anything that weakens them is an explicit option, documented with its risk.
- Nothing the client sends identifies it: get addresses from `clientIp()`, never from `X-Forwarded-For` or similar headers directly.
- Only `HyperError` messages reach clients. Log other errors; don't put their message in a response.
- Anything stored and served again (caches, idempotency, sessions) is keyed by caller as well as URL, and caches bypass `Range` / partial responses.
- Bound what a request can make the server hold: body size, nesting depth, number of stored keys.
- Compare secrets in constant time, refuse empty or short ones at boot, redact `env.secrets` in logs, and never print env/secret values from CLI checks without an explicit opt-in flag.
- Auth and security headers must run on every path to a handler, including static routes, `.router()`, `invoke()`, MCP, and `Bun.serve` native routes. Never register a route through two paths; keep `app.fetch()` and `.listen()` in parity (`serve-parity.test.ts`).
- Fail closed on composition and auth checks: sub-app mounting (`sub-app.ts`) must preserve scoped guards or throw at startup for root-only config, auth verifiers reject every falsy return value, middleware chains stay re-entrant when `next()` is called more than once, and CSRF tokens stay bound to the active session ID and rotate on login/regeneration.
- A security fix comes with a test that fails without it.

## When you change a component

1. Update its page in `apps/website/content/docs/packages/`, and any guide that mentions the behavior.
2. Add a line to `CHANGELOG.md` under `[Unreleased]`. Mark breaking changes.
3. Bump `version` in its `package.json` if it hasn't been bumped since the last release. `hyper update` only looks at versions.

## Before you finish

```bash
bun run check
bun test
bun audit
```

`bun run check` includes `docs:check`, which type-checks the examples in the docs. Mark a block ` ```ts nocheck ` only if it can't compile by design.
