# Security defaults

Hyper separates always-on **request-boundary protection** (`DEFAULT_SECURITY`) from opt-in **strict response/gateway hardening** (`STRICT_SECURITY`).

## Always on (`DEFAULT_SECURITY`)

Every `new Hyper()` enforces these without configuration:

- **1 MB body limit** (`bodyLimitBytes: 1_048_576`, overridable per route) with early rejection.
- **JSON prototype-pollution guard** (`rejectProtoKeys: true`) rejects bodies containing `__proto__`, `constructor`, or `prototype` keys.
- **JSON nesting depth cap** (`maxJsonDepth: 64`) blocks deeply nested payloads before parsing.
- **Path traversal guard** on route params (`..`, encoded variants).
- **`Server` header suppressed** on every response — zero footprinting.
- **Generic 500s** — only a thrown `HyperError` or a returned response reaches the client. Any other error becomes `internal_error` and is logged.
- **Proxy headers ignored** — client addresses come from the socket until `trustedProxies` or `trustedHeader` says otherwise.
- **Explicit CORS** — never `*` by accident. `@hyper/cors` refuses any config that would emit `*` + `credentials: true`, and rejects bare `*` unless you set `allowAnyOrigin: true`.

## Opt-in response & gateway hardening (`STRICT_SECURITY`)

Pass `security: STRICT_SECURITY` for browser-facing or direct-to-internet deployments to add security response headers, HSTS, method-override rejection, and a 30 s default handler timeout:

```ts
import { Hyper, STRICT_SECURITY } from "@hyper/core"

export default new Hyper({ security: STRICT_SECURITY })
```

| Header                         | Value under `STRICT_SECURITY`                                             | Why                                        |
| ------------------------------ | ------------------------------------------------------------------------- | ------------------------------------------ |
| `X-Content-Type-Options`       | `nosniff`                                                                 | Blocks MIME sniffing on browsers           |
| `X-Frame-Options`              | `DENY`                                                                    | Stops clickjacking for API origins         |
| `Referrer-Policy`              | `strict-origin-when-cross-origin`                                         | Tight referrer for links out               |
| `Cross-Origin-Opener-Policy`   | `same-origin`                                                             | Process isolation for browsing contexts    |
| `Cross-Origin-Resource-Policy` | `same-origin`                                                             | Blocks cross-origin asset loads by default |
| `Strict-Transport-Security`    | `max-age=15552000; includeSubDomains` on HTTPS when `NODE_ENV=production` | HSTS never leaks on localhost/dev          |

`STRICT_SECURITY` also enables:

- **Method-override rejection** (`rejectMethodOverride: true`) — `X-HTTP-Method-Override`, `X-Method-Override`, and `_method` query/param return `400 method_override_rejected`.
- **Request timeout** (`requestTimeoutMs: 30_000`) — global `30s` default; override per-route via `meta.timeoutMs`.

Content Security Policy is opt-in via `@hyper/csp` (sensible strict API defaults + nonce support for HTML-serving apps).

## Secrets & auth

- **JWT secrets** must be ≥32 bytes (`@hyper/auth-jwt`). Pass
  `allowShortSecret: true` only in tests.
- **Session secrets** must be ≥32 bytes (`@hyper/session`). Same
  escape hatch exists for tests.
- **CSRF double-submit** via `csrfGuard` middleware — only enforced on
  already-established sessions, so logins still work. Token lives in a
  `csrf` cookie and must echo in `X-CSRF-Token`.
- **Auth rate-limit plugin** — mark endpoints with
  `meta: { authEndpoint: true }` to opt into automatic per-route rate
  limits. Returns `429 rate_limit_exceeded` as a proper `HyperError`.

## Static analysis — `hyper security --check`

```bash
hyper security --check
hyper security --check --json | jq
```

Reports pass/warn/fail for the posture above plus common
misconfigurations (disabled headers, weak timeouts, missing auth rate
limits, disabled method-override guard, MCP tools that change data without
auth). Exits non-zero on any `fail`
— run this in CI.

## Overriding defaults

Defaults are chosen so that you don't have to think about them. Every
override exists, but it's off the happy path:

```ts
import { Hyper, STRICT_SECURITY } from "@hyper/core"

export default new Hyper({
  security: {
    ...STRICT_SECURITY,
    requestTimeoutMs: 5_000, // default under STRICT_SECURITY: 30_000
    hstsEnv: "staging", // default: "production"
  },
}).listen(3000)
```

The framework philosophy: unsafe has to be typed out.
