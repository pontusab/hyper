# @hyper/testing

Testing helpers for Hyper apps — `call`, matchers, memory stores, fuzz.

## Install

```bash
bunx hyper add testing
```

Wires the alias `@hyper/testing` to `src/hyper/testing/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { assertResponse, call } from "@hyper/testing"

const app = new Hyper().get("/", () => ok({ hello: "world" }))

const res = await call(app, "GET", "/")
await assertResponse(res).hasStatus(200).hasJson({ hello: "world" })
```

`call` accepts both `Hyper` instances and built `HyperApp` values, so the same helper works for unit and integration tests.

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/testing](https://hyperjs.ai/docs/packages/testing)**.

## License

MIT
