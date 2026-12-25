# Hyper Security Audit Checklist

Check every applicable section against each file in scope.

## 1. Dispatch & Multi-Path Parity (`@hyper/core`)

- [ ] `app.fetch()`, `Bun.serve({ routes })`, `.listen()`, `invoke()`, `group.call()`, static routes, `.router()`, `.ws()`, and MCP all run the same auth, header, body-limit, and error-sanitization pipeline.
- [ ] `MINIMAL_SECURITY` still enforces `serverHeader: false` (strips `Server` header), `rejectProtoKeys`, `maxJsonDepth`, and `bodyLimitBytes`.
- [ ] `sub-app.ts` fails closed at mount time for root-only config (`env`, `security`, `formatError`, `websocket`, app-wide plugin hooks) and isolates sub-app `decorate()`, `derive()`, and scoped hooks from parent and sibling sub-apps.
- [ ] Middleware chains stay re-entrant if `next()` is called more than once; all package middleware uses `tagMiddleware(mw, "@hyper/<pkg>")`.

## 2. Headers, Cookies, Redirects & Caching

- [ ] `ctx.cookies()` and `ctx.responseHeaders` flush onto every response type (string, plain object, `ok()`, `redirect()`, immutable `Response.redirect()`, async, JSON POST fast path) and drop on thrown errors.
- [ ] Multi-value `Set-Cookie` headers are preserved via `getSetCookie()` + `append()` — never overwritten with `Headers.forEach` + `set()`.
- [ ] `Server` header is stripped whenever copying or merging headers (`copyHeadersSafe`, `applyDefaultHeaders`, `prepareStaticResponse`, `problem`).
- [ ] Prebaked header templates are never mutated across requests (sequential request isolation).
- [ ] Redirect locations reject CR, LF, and NUL bytes (`[\r\n\0]`) and never allow open redirects to attacker-controlled origins/protocols (`//evil.com`, `javascript:`).
- [ ] Caches and idempotency stores key by caller/auth identity as well as URL/method, bypass `Range` / `206` partial responses, and honor `Cache-Control: no-store` / `private`.

## 3. Input Parsing, Encoding & Resource Bounds

- [ ] Request body size (`bodyLimitBytes`) is enforced even when `Content-Length: 0` is spoofed or `Content-Length` is omitted (chunked streaming).
- [ ] Strict digit-only `Content-Length` parsing + post-read byte-length verification on `app.fetch()` fast paths.
- [ ] `assertJsonDepthText()` runs **before** `JSON.parse()` on both HTTP bodies and WebSocket frames (`http/request.ts`, `http/ws.ts`), and MessagePack/custom decoders enforce byte, depth, and element bounds.
- [ ] Prototype-pollution keys (`__proto__`, `constructor`, `prototype`) are rejected in JSON, query params, URL-encoded forms, and `Object.hasOwn` guards map/object lookups (`invoke`, headers, params).
- [ ] Method override rejection catches headers AND both plain (`?_method=`) and percent-encoded (`?%5Fmethod=`) query keys.
- [ ] In-memory stores (`Map`/`Set`/LRU caches/rate limiters/session stores/ring buffers) have hard `maxEntries` / byte caps and reclaim expired entries.
- [ ] SSE and streaming responses sanitize CR/LF/NUL in `event:`/`id:` fields, enforce pull-based backpressure, and cancel cleanly on client disconnect.

## 4. Client Identity, Proxying & Static Files

- [ ] Caller IP is always resolved via `clientIp()` — never directly from `X-Forwarded-For`, `X-Real-IP`, or `Forwarded`.
- [ ] Reverse proxies (`@hyper/proxy`, `@hyper/arcjet`) strip untrusted forwarded headers unconditionally and validate upstream URLs against SSRF / host confusion.
- [ ] Static file helpers (`file()`, `@hyper/static`) block `..`, backslashes, NUL bytes, dotfiles, and symlinks escaping the root, and bound `realpath` caches.

## 5. Auth, Sessions, CSRF, OAuth, JWT & Webhooks

- [ ] Auth verifiers fail closed on every falsy return value (`null`, `undefined`, `false`, `""`, `0`) and never trust prototype properties.
- [ ] Secret comparisons use `timingSafeEqualStr()` (UTF-8 byte-length checked) or `crypto.timingSafeEqual` on equal-length buffers.
- [ ] Empty or short secrets throw at boot unless an explicitly documented opt-out flag is passed (and empty secrets are always rejected).
- [ ] Session cookies default to `HttpOnly`, `SameSite=Lax`, and HTTPS-aware `Secure`; `SessionHandle` internals use `#private` fields.
- [ ] CSRF tokens are HMAC-bound to the active session ID, rotate on login/`regenerate()`, and clear on `destroy()`.
- [ ] OAuth verifies PKCE S256, `state` before mutating cookies, OIDC `sub`/`iss`/`aud`, and uses `redirect: "error"` on upstream token/JWKS/userinfo fetches.
- [ ] Webhooks verify HMAC signatures over raw request bytes with timestamp replay windows and constant-time comparison.
- [ ] WebSocket routes enforce default CSWSH `Origin` validation unless `allowAnyOrigin: true` is explicitly set.

## 6. Errors, Secrets, Logging & CLI

- [ ] Only `HyperError` messages cross the HTTP boundary; unknown errors scrub to generic 500s (`asHyperError`) while logging full details server-side.
- [ ] `validateResponses()` never logs raw response payloads or leaks internal validation issues to clients.
- [ ] `env.secrets` paths are redacted in structured logs (`@hyper/log`, `@hyper/evlog`, `@hyper/sentry`) and CLI commands never print secret values without explicit opt-in.
- [ ] Request IDs are validated (`isSafeRequestId`) and stored in WeakMaps (`setRequestId`/`getRequestId`), never via `_private` properties on `ctx`.
- [ ] `@usehyper/cli` sandboxes file/lockfile writes against path traversal, validates env keys/newlines, and escapes shell/ANSI boundaries.

## 7. Architecture & Bundle Hygiene

- [ ] Zero `as any`, `@ts-ignore`, or unguarded `node:crypto` imports in `@hyper/core` (preserves `bun compile --trim`).
- [ ] `"sideEffects": false` is truthful — no eager `new Headers(...)`, `AsyncLocalStorage`, timers, or runtime work at module top level.
- [ ] Per-instance / per-boot state is isolated across cloned apps (`testApp`) and closeable handles implement `[Symbol.asyncDispose]()`.
