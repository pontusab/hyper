# @hyper/openapi-valibot

Valibot `SchemaConverter` for `@hyper/openapi`.

## Install

```bash
bunx hyper add openapi openapi-valibot
bun add valibot
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { openapiHandlers } from "@hyper/openapi"
import { valibotConverter } from "@hyper/openapi-valibot"

const app = new Hyper().get("/health", "ok")
const oa = openapiHandlers(app.build(), { converters: [valibotConverter] })

app.get("/openapi.json", ({ req }) => oa.spec(req))
app.get("/docs", ({ req }) => oa.docs(req))

export default app
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/openapi-valibot](https://hyperjs.ai/docs/packages/openapi-valibot)**.

## License

MIT
