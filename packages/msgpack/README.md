# @hyper/msgpack

MessagePack wire format for Hyper — content-negotiated encode/decode.

## Install

```bash
bunx hyper add msgpack
```

Wires the alias `@hyper/msgpack` to `src/hyper/msgpack/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

```ts
import { Hyper } from "@hyper/core"
import { msgpack } from "@hyper/msgpack"

export default new Hyper().use(msgpack()).listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/msgpack](https://hyperjs.ai/docs/packages/msgpack)**.

## License

MIT
