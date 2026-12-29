# @hyper/core

Hyper core — the only hard dependency across the Hyper ecosystem. Zero runtime dependencies. Built on Web Standards with native speed on Bun, Node.js, and Cloudflare Workers.

## Install

```bash
bunx hyper add core
```

Wires `@hyper/core` to `src/hyper/core/`. See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

```ts
import { Hyper, ok } from "@hyper/core"

export default new Hyper().get("/", () => ok({ hello: "world" })).listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/core](https://hyperjs.ai/docs/packages/core)**.

## License

MIT
