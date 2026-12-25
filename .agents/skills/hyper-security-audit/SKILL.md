---
name: hyper-security-audit
description: Run a systematic, zero-skip security and code-quality audit tailored to the Hyper monorepo (Bun.serve, @hyper/core, auth/session/oauth/workos, middleware, CLI, MCP, and Effect packages). Use when auditing Hyper for security vulnerabilities, reviewing PRs/diffs for security regressions, preparing a release, or running a recurring security sweep.
---

# Hyper Security Audit

Perform a deterministic, source-grounded security audit tailored to Hyper's architecture and threat model. Hyper components are copied directly into consumer projects, so any insecure default, dispatch-path mismatch, or leaky abstraction ships to every downstream app.

## Choose a Scope

1. **Diff audit** (daily / pre-commit / PR): audit only files touched since `origin/main` or the target base ref (`git diff --name-only origin/main...HEAD`), plus their direct callers and dispatch boundaries.
2. **Package audit** (after touching a package): audit **100%** of non-test source files in `packages/<name>/src/` — build an explicit file list first and read every file from line 1 to EOF. Never skim or sample.
3. **Full workspace audit** (pre-release / scheduled): run the automated scanner across the whole repo, then sweep domains in waves (`core` -> `auth/session/oauth/jwt/workos/api-key/basic-auth` -> `cache/idempotency/rate-limit/ip-filter/proxy/static` -> `effect/mcp/dev-mcp/client/trpc/cli`), tracking every file in a coverage checklist so nothing is missed across turns.

## Audit Workflow

Follow these 4 steps in order:

### Step 1: Run Deterministic Invariant Scanner & Dependency Audit

Run the bundled scanner script (execute it, do not modify it to hide hits):

```bash
bun .agents/skills/hyper-security-audit/scripts/audit-scan.ts
bun audit
```

Optionally scope the scanner to one package or diff:

```bash
bun .agents/skills/hyper-security-audit/scripts/audit-scan.ts packages/core/src
bun .agents/skills/hyper-security-audit/scripts/audit-scan.ts --diff origin/main
```

Investigate every reported warning before moving on.

### Step 2: Exhaustive Source Review with Coverage Ledger

1. Enumerate every target non-test `.ts` file up front (`Glob` or `git diff --name-only`).
2. Read every file in scope completely (line 1 to EOF) against [checklist.md](checklist.md).
3. Record each inspected file in your working ledger as `clean` or `finding` — do not finish an audit while files in scope remain unread.
4. For deep multi-unit or threat-model audits, pair this skill with the installed Cloudflare `security-audit` skill (`~/.agents/skills/security-audit`), which automatically loads `.security-audit/context.md`.

### Step 3: Validate Every Candidate

A finding is **confirmed** only when you can state all six elements from source:

- **Principal & input**: who sends the untrusted input and through which entry point (`app.fetch`, `Bun.serve`, `.ws`, `invoke`, MCP, CLI).
- **Intended control**: the invariant or check that should block it.
- **Boundary crossed**: exact file, line range, and bypass path.
- **Concrete impact**: what an attacker gains (auth bypass, cross-tenant leak, secret disclosure, DoS, header/cookie injection, privilege escalation).
- **Severity**:
  - **Critical**: unauthenticated RCE, full data/store takeover, or arbitrary account takeover.
  - **High**: full defeat of an explicit security control (auth/CSRF/origin bypass, cross-tenant cache/context leak, secret leakage, unauthenticated remote crash/DoS).
  - **Medium**: real boundary violation with narrower blast radius or specific preconditions.
  - **Low**: non-secret disclosure, defense-in-depth hardening gap, or minor parity drift.
- **Minimal fix**: narrowest source change at the trust boundary.

Drop speculative "best practice" noise without a concrete boundary violation.

### Step 4: Fix, Prove with Regression Tests, and Verify

Per `AGENTS.md`:

- Every security fix **must** include a regression test that fails without the fix.
- Verify `app.fetch()` and `Bun.serve` / `.listen()` parity for any core or middleware fix.
- Update `CHANGELOG.md` (`[Unreleased]`) and package docs when behavior changes.
- Run full verification before finishing:

```bash
bun run check
bun test
bun audit
```

## Report Template

When presenting audit findings (without or alongside fixes), use this structure:

```markdown
# Hyper Security Audit — <Scope>

## Coverage

- Files inspected: <N>/<N> (100% of scope)
- Automated scanner: <0 alerts | N alerts triaged>
- `bun audit`: <0 vulnerabilities | details>

## Findings

### [SEVERITY] <Short title> — `path/to/file.ts:line`

- **Boundary**: <entry point -> bypassed control>
- **Impact**: <concrete attacker outcome>
- **Fix**: <minimal source change>
- **Regression test**: `path/to/test.ts` (<test name>)

## Verification

- `bun run check`, `bun test`, `bun audit` results
```

## Additional Resources

- Domain-by-domain Hyper security checklist: [checklist.md](checklist.md)
- Automated static invariant scanner: [scripts/audit-scan.ts](scripts/audit-scan.ts)
- Repository threat context for Cloudflare `security-audit`: `../../../.security-audit/context.md`
