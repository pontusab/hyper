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

## Code Style & Architecture

Every package in this repo follows the same bar set by `@hyper/core`:

- **Single-responsibility, domain-focused modules**: organize multi-file packages by clear domain boundaries (like `core/src/{runtime,routing,http,security,schema,tooling}/`), start each source file with a concise one-line docstring, and extract repeated wiring instead of copy-pasting blocks across handlers or verbs.
- **No sloppy casts or leaky internals**: avoid `as any`, `as never`, and underscore-prefixed `_private` properties on objects exposed to handlers. Use `#private` class fields (so `Object.keys`, `JSON.stringify`, and logs can never leak secrets or internal state), typed interfaces, and `tagMiddleware(mw, "@hyper/<pkg>")` instead of mutating `__hyperTag`.
- **Keep `"sideEffects": false` truthful**: never allocate `new Headers(...)` or run runtime work eagerly at module top level; lazily materialize prebaked headers/caches on first use.
- **Clear, idiomatic names**: prefer readable names (`bodyLimitBytes`, `rejectProtoKeys`, `hasMiddleware`, `literalChars`) over cryptic abbreviations. Never trade readability for trivial byte savings.
- **Safe HTTP & crypto primitives**: use `timingSafeEqualStr()` (byte-length checked, never UTF-16 `.length`) for string secret comparisons, preserve multi-value `Set-Cookie` headers via `getSetCookie()` + `append()` instead of `Headers.forEach` + `set()`, and strip `server` headers when merging user headers.
- **Clean lifecycles & modern APIs**: keep per-instance / per-boot state isolated (never share mutable disposers across cloned apps), support `[Symbol.asyncDispose]()` on closeable handles, and prefer `@hyper/core`'s standalone APIs (`invoke()`, `testApp()`, `route.*`, `defineEnv()`, `decorate()`/`derive()`, `tagMiddleware()`).

## Documentation Writing

Docs in `apps/website/content/docs/` should read like one engineer talking to another — direct, plain, and practical:

- **Lead with the problem, not compiler internals**: explain what the developer is trying to do and why Hyper works this way before diving into details.
- **Plain English prose, minimal backticks**: never put inline code snippets, call signatures, object literals, or chains of method names inside regular sentences. Put syntax in fenced code blocks and exact option names/defaults in reference tables. Only use inline backticks in prose for literal file paths (`src/app.ts`), CLI commands (`hyper add log`), or a single identifier when there is no plain-English substitute.
- **Short paragraphs, natural rhythm**: keep paragraphs to 1–3 sentences. Prefer short subsections or plain sentences over `**Bold Label** — wall of text` bullets, em-dash crutches, and hype words ("seamless", "delightful", "first-class", "zero boilerplate").
- **State tradeoffs and failure modes honestly**: tell readers what happens when something fails, what defaults protect them, and when another option is a better fit.
- **Clean frontmatter**: write frontmatter `description` in plain English with no inline backticks (it appears verbatim in page metadata and `/llms.txt`).

## When you add a new package

1. **Create `packages/<name>/`**:
   - `package.json`: `"name": "@hyper/<name>"`, `"private": true`, `"sideEffects": false`, `"exports"`, `"scripts": { "typecheck": "bun check", "test": "bun test" }`, `"peerDependencies"` (include `"@hyper/core": "workspace:*"` if used; put external SDKs here so bundle delta measures them cleanly), and `"hyper": { "title": "<Unique Title>", "envVars"?: { ... }, "docs"?: "..." }`.
   - `src/index.ts`, `src/__tests__/<name>.test.ts`, and `README.md`.
   - Run `bun install` to link the workspace package in `bun.lock`.
2. **Register in CLI, perf telemetry & snapshots**:
   - Add `<name>` to `packages/cli/src/ui/categories.ts`.
   - Add `<name>` to `PACKAGE_META` in `tools/bench-packages.ts` (and a verified hot-path case in `buildHotPathCases()` if `scope: "hot-path"`), then run `bun run bench:packages` to update `apps/website/lib/package-perf.json`.
   - Run `bun run build:snapshots && bun run registry:check` so `/r/*`, `/mcp`, and the CLI offline snapshot include it.
3. **Wire into the website**:
   - Add its doc page at `apps/website/content/docs/packages/<name>.mdx`.
   - Add `"<name>"` to `PACKAGES` in `apps/website/lib/docs.ts`.
   - Add its 28×28 geometric SVG path to `apps/website/lib/package-icons.ts` and add its catalog card entry to `modules` in `apps/website/components/module-grid.tsx`.
   - If it is a third-party integration: also add it to `apps/website/lib/integrations.ts`, `apps/website/lib/integration-wordmarks.ts`, `apps/website/content/docs/integrations.mdx`, and (if it uses standard env vars) `packages/env/src/presets.ts`.
4. **Update release notes & agent rules**:
   - Add a line to `CHANGELOG.md` under `[Unreleased]`.
   - Mention it in `packages/cli/registry-sources/agent-rules/files/AGENTS.md` if coding agents building Hyper apps should know about it.

## When you change a component

1. Update its page in `apps/website/content/docs/packages/`, and any guide that mentions the behavior.
2. Re-run `bun run bench:packages` (or `bun run bench:packages --bundle-only` if hot-path runtime behavior didn't change) and `bun run build:snapshots` so `package-perf.json` and registry snapshots stay in sync.
3. Add a line to `CHANGELOG.md` under `[Unreleased]`. Mark breaking changes.
4. Bump `version` in its `package.json` if it hasn't been bumped since the last release. `hyper update` only looks at versions.

## Before you finish

```bash
bun run check
bun test
bun audit
```

`bun run check` includes `docs:check`, which type-checks the examples in the docs. Mark a block ` ```ts nocheck ` only if it can't compile by design.
