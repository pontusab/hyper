# Security context: Hyper monorepo

## Component distribution model

Signals: package, registry, snapshot, hyper, default, security, preset

- Hyper components under `packages/` are copied directly into downstream user applications via `@usehyper/cli`. Any insecure default, unsafe fallback, or leaky internal state ships to every consumer project. Does every new option default to the safe choice, with any weakening gated behind an explicitly documented opt-out flag?

## Client identity and proxy headers

Signals: x_forwarded_for, forwarded, client_ip, ip, proxy, remote, address, rate_limit, ip_filter

- Client-supplied headers (`X-Forwarded-For`, `X-Real-IP`, `Forwarded`) are untrusted unless an operator explicitly configures `trustedProxies` or `trustedHeader` via `clientIp()` in `@hyper/core`. Does every IP-dependent control (`rate-limit`, `ip-filter`, `arcjet`, `proxy`, logs) resolve caller addresses through `clientIp()` and strip spoofed forwarding headers when proxying?

## Multi-path dispatch parity

Signals: fetch, routes, listen, invoke, bun_routes, static_response, sub_app, mount, ws, mcp

- Every route can execute through `app.fetch()`, native `Bun.serve({ routes })`, `invoke()`, `group.call()`, `.ws()`, mounted sub-apps (`sub-app.ts`), or MCP handlers. Does every security control (default headers, `server` stripping, method-override rejection, auth middleware, body limits, response side effects) run identically across all dispatch paths?

## Cookies, headers, and caching

Signals: cookie, set_cookie, response_headers, cache, idempotency, etag, range, redirect, server

- Cached or stored responses (`cache`, `idempotency`, `session`, `static`, `etag`) are shared across callers if keyed only by URL. Are stored entries keyed by caller/auth scope, do caches bypass `Range` / `206` partial responses, are multi-value `Set-Cookie` headers preserved via `getSetCookie()` + `append()`, and is the `server` header stripped on every response path?

## Secrets, auth, and error boundaries

Signals: secret, token, password, hmac, jwt, oauth, csrf, session, auth, verify, error, hyper_error, env, log

- Only `HyperError` messages may cross the HTTP wire; all unknown errors must scrub to a generic 500 with details kept in server logs only. Are secrets compared with `timingSafeEqualStr()` (UTF-8 byte length), rejected when empty/short at boot, encapsulated via `#private` fields, redacted via `env.secrets`, and do auth verifiers reject every falsy return value while binding CSRF tokens to the active session ID?

## Resource bounds and parser safety

Signals: json, parse, body, depth, proto, content_length, limit, max, store, map, set, stream, sse, ws

- Untrusted requests can target CPU, stack depth, or memory via oversized bodies, spoofed `Content-Length: 0`, deeply nested JSON/MessagePack/WebSocket frames, prototype-pollution keys (`__proto__`, `constructor`, `prototype`), percent-encoded query overrides (`%5Fmethod`), or unbounded in-memory `Map`/`Set` stores. Are all sizes, depths, and store entry counts bounded before parsing or storing?
