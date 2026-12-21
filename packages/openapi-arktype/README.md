# @hyper/openapi-arktype

ArkType `SchemaConverter` for `@hyper/openapi`.

## Install

`arktype` is added to your `package.json` automatically as a peer dependency.

```bash
bunx hyper add openapi openapi-arktype
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { openapiPlugin } from "@hyper/openapi"
import { arktypeConverter } from "@hyper/openapi-arktype"

export default new Hyper().use(openapiPlugin({ converter: arktypeConverter })).listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/openapi-arktype](https://hyperjs.ai/docs/packages/openapi-arktype)**.

## License

MIT
