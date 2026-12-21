# @hyper/otel

OpenTelemetry tracing + SLO histograms for Hyper.

## Install

```bash
bunx hyper add otel
```

Wires the alias `@hyper/otel` to `src/hyper/otel/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

```ts
import { Hyper } from "@hyper/core"
import { otelMiddleware } from "@hyper/otel"

export default new Hyper().use(otelMiddleware()).listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/otel](https://hyperjs.ai/docs/packages/otel)**.

## License

MIT
