# @hyper/openapi-valibot

Valibot `SchemaConverter` for `@hyper/openapi`.

## Install

`valibot` is added to your `package.json` automatically as a peer dependency.

```bash
bunx hyper add openapi openapi-valibot
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { openapiPlugin } from "@hyper/openapi"
import { valibotConverter } from "@hyper/openapi-valibot"

export default new Hyper().use(openapiPlugin({ converter: valibotConverter })).listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/openapi-valibot](https://hyperjs.ai/docs/packages/openapi-valibot)**.

## License

MIT
