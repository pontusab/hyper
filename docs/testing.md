# Testing Hyper apps

Hyper ships `@hyper/testing` with everything you need to write fast,
deterministic tests against an in-process app — no sockets, no ports,
no fixtures to wire up.

```ts
import { Hyper, ok } from "@hyper/core"
import { asUser, assertResponse, call } from "@hyper/testing"

const app = new Hyper()
  .decorate(() => asUser({ id: "u1", roles: ["admin"] }))
  .get("/me", ({ ctx }) => ok({ id: ctx.user.id }))

const res = await call(app, "GET", "/me")
await assertResponse(res).hasStatus(200).hasJson({ id: "u1" })
```

`call` accepts both `Hyper` instances (returned from `new Hyper()`) and
built `HyperApp` values, so the same helpers work for unit and
integration tests.

## What you get

| Helper                                                      | Use for                                                         |
| ----------------------------------------------------------- | --------------------------------------------------------------- |
| `call(app, method, path, init)`                             | Shortcut for `app.fetch(new Request(...))`                      |
| `fakeRequest(method, path, init)`                           | Build a `Request` with JSON body + headers                      |
| `assertResponse(res)`                                       | Fluent matchers: `hasStatus`, `hasJson`, `hasHeader`, `isError` |
| `asUser({ id, roles })`                                     | Produce a ctx stub satisfying `AppContext["user"]`              |
| `memoryKv()` / `memoryDb()` / `memoryRateLimiter()`         | In-memory store stand-ins                                       |
| `testClock()` / `useTestClock()` / `advanceTime(ms)`        | Deterministic time                                              |
| `captureEvents(app)`                                        | Record the method, path, and status of every response           |
| `mockPlugin({...})`                                         | One-shot plugin for tests                                       |
| `mockCtx({...})`                                            | Typed `AppContext` stub                                         |
| `snapshotManifest(app)`                                     | Capture OpenAPI / MCP / client for snapshot tests               |
| `signJwtHS256(payload, secret)` / `bearerAsUser(...)`       | Sign tokens for auth tests                                      |
| `expectTypeOf<X>()` / `expectRoute<R>()` / `expectApp<A>()` | Compile-time assertions                                         |
| `fuzzRoute(app, "POST /users")`                             | Run the built-in attack corpus                                  |

## Deterministic time

```ts
import { advanceTime, memoryKv, testClock, useTestClock } from "@hyper/testing"

const clock = useTestClock(testClock())
const kv = memoryKv(clock)
advanceTime(5_000) // `clock.now()` moves; `Date.now()` and `setTimeout` don't
```

## Request events

```ts
import { call, captureEvents } from "@hyper/testing"

const { app: captured, capture } = captureEvents(app.build())
await call(captured, "POST", "/orders", { json: { id: "o1" } })
expect(capture.has({ path: "/orders", status: 201 })).toBe(true)
```

To check log fields, pass `memoryDrain()` from `@hyper/log` to `log({ drains })` and read `drain.events`.

## Type-level tests

```ts
import { expectTypeOf } from "@hyper/testing/types"

expectTypeOf<Input<typeof users.list>>().toEqualTypeOf<void>()
```

## Fuzzing

```ts
import { fuzzRoute } from "@hyper/testing/fuzz"

const report = await fuzzRoute(app, "POST /users")
expect(report.ok).toBe(true)
```

The built-in corpus covers prototype pollution, path traversal,
oversized payloads, method-override smuggling, malformed JSON, CSRF, and
a dozen other common mistakes. Feed your own via `{ extraCases: [...] }`.

## `hyper test` CLI

```bash
hyper test                   # example contracts + bun:test
hyper test --fuzz            # + run fuzzRoute against every route
hyper test --types           # + run bun check
hyper test --reporter=junit  # emit test-report.xml
```

## `hyper dev --test`

Run `bun test --watch` alongside the app during development:

```bash
hyper dev --test
```
