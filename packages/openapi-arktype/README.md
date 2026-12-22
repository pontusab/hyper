# @hyper/openapi-arktype

ArkType `SchemaConverter` for `@hyper/openapi`.

## Install

```bash
bunx hyper add openapi openapi-arktype
bun add arktype
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { openapiHandlers } from "@hyper/openapi"
import { arktypeConverter } from "@hyper/openapi-arktype"

const app = new Hyper().get("/health", "ok")
const oa = openapiHandlers(app.build(), { converters: [arktypeConverter] })

app.get("/openapi.json", ({ req }) => oa.spec(req))
app.get("/docs", ({ req }) => oa.docs(req))

export default app
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/openapi-arktype](https://hyperjs.ai/docs/packages/openapi-arktype)**.

## License

MIT
