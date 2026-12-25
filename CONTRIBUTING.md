# Contributing to Hyper

Thanks for your interest in contributing to Hyper.

## Runtime focus

Hyper is **focused exclusively on Bun** right now. Core and registry components lean directly on Bun-native APIs (`Bun.serve({ routes })`, `bun:sqlite`, `Bun.redis`, `Bun.file()`, and AOT builds) so we can keep performance high, code simple, and security defaults consistent.

- **Please do not open PRs adding support for other runtimes or host-specific adapters** (such as Cloudflare Workers, Node.js, Deno, or runtime polyfill layers) at this stage. Spreading runtime-specific fallbacks across core and packages adds maintenance and security surface while the Bun-native core is still settling.
- **Planned standard adapter:** Once the core APIs and component contracts are stable, we plan to introduce a single standard runtime adapter interface so non-Bun hosts can plug in cleanly without changing core or individual packages.

## Before opening a PR

- **Open an issue first** before starting work on a new package, a large refactor, or an architectural change so we can align on scope.
- **Keep PRs focused.** One clear change per PR is much easier to review and merge than a multi-PR stack.
- **Follow the repo standards.** Read [`AGENTS.md`](./AGENTS.md) for security invariants, code style, and package checklists.

## Local development

Requires **Bun >= 1.5.0**.

```bash
bun install
bun run check
bun test
bun audit
```

Every security fix or behavioral change should include tests that fail without the change.

## Security issues

Please do not report security vulnerabilities in public issues or PRs. See [`SECURITY.md`](./SECURITY.md) for private disclosure instructions.
