# @hyper/compress

Content-negotiated gzip/brotli compression plugin for Hyper.

## Install

```bash
bunx hyper add compress
```

Wires the alias `@hyper/compress` to `src/hyper/compress/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

```ts
import { Hyper } from "@hyper/core"
import { compress } from "@hyper/compress"

export default new Hyper().use(compress()).listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/compress](https://hyperjs.ai/docs/packages/compress)**.

## License

MIT
