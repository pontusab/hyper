# @hyper/openapi-zod

Zod (v3 + v4) `SchemaConverter` for `@hyper/openapi`.

## Install

```bash
bunx hyper add openapi openapi-zod
bun add zod
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { openapiHandlers } from "@hyper/openapi"
import { zodConverter } from "@hyper/openapi-zod"

const app = new Hyper().get("/health", "ok")
const oa = openapiHandlers(app.build(), { converters: [zodConverter] })

app.get("/openapi.json", ({ req }) => oa.spec(req))
app.get("/docs", ({ req }) => oa.docs(req))

export default app
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/openapi-zod](https://hyperjs.ai/docs/packages/openapi-zod)**.

## License

MIT
