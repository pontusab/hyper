# @hyper/openapi

OpenAPI 3.1 / 3.2 serializer and Scalar API Reference (with optional Swagger UI) for Hyper with automatic Standard JSON Schema v1 detection and pluggable `SchemaConverter` support.

## Install

```bash
bunx hyper add openapi
```

Zod v4, ArkType v2.1+, and Effect Schema project automatically via Standard JSON Schema v1. Valibot does not implement it, so add `openapi-valibot` and pass its converter. For older Zod and ArkType versions, use `openapi-zod` or `openapi-arktype`.

## Usage

```ts
import { Hyper } from "@hyper/core"
import { openapiHandlers } from "@hyper/openapi"

const app = new Hyper().get("/health", "ok")
const oa = openapiHandlers(app.build(), { openapiVersion: "3.2.0" })

app.get("/openapi.json", ({ req }) => oa.spec(req))
app.get("/docs", ({ req }) => oa.docs(req))

export default app
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/openapi](https://hyperjs.ai/docs/packages/openapi)**.

## License

MIT
