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
import { otel } from "@hyper/otel"
import { trace } from "@opentelemetry/api"

export default new Hyper().use(otel({ tracer: trace.getTracer("my-api") })).listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/otel](https://hyperjs.ai/docs/packages/otel)**.

## License

MIT
