# @hyper/openapi

OpenAPI 3.1 / 3.2 serializer and Scalar API Reference (with optional Swagger UI) for Hyper with automatic Standard JSON Schema v1 detection and pluggable `SchemaConverter` support.

## Install

```bash
bunx hyper add openapi
```

Zod v4, Valibot, ArkType, and Effect Schema project automatically via Standard JSON Schema v1. For legacy schemas, pair with `openapi-zod`, `openapi-valibot`, or `openapi-arktype`.

## Usage

```ts
import { Hyper } from "@hyper/core"
import { openapiPlugin } from "@hyper/openapi"

export default new Hyper().use(openapiPlugin({ openapiVersion: "3.2.0" })).listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/openapi](https://hyperjs.ai/docs/packages/openapi)**.

## License

MIT
