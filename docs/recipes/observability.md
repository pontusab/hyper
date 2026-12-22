# Recipe: OpenTelemetry + structured logging

## Structured logging (built in)

`log()` writes one JSON event per request, with the method, path, status,
duration, and request ID. Add your own fields with `ctx.log.set()`:

```ts
import { Hyper, created } from "@hyper/core"
import { type LogBuilder, log } from "@hyper/log"
import * as v from "valibot"

declare module "@hyper/core" {
  interface AppContext {
    log: LogBuilder
  }
}

const OrderSchema = v.object({ id: v.string(), total: v.number() })

export default new Hyper()
  .use(log({ service: "orders" }))
  .post("/orders", { body: OrderSchema }, ({ body, ctx }) => {
    ctx.log.set({ orderId: body.id, total: body.total })
    return created(body)
  })
  .listen(3000)
```

## OpenTelemetry traces and latency

```ts
import { trace } from "@opentelemetry/api"
import { NodeSDK } from "@opentelemetry/sdk-node"
import { Hyper, ok } from "@hyper/core"
import { SloRecorder, otel } from "@hyper/otel"

new NodeSDK({ serviceName: "my-api" }).start()

const recorder = new SloRecorder()

export default new Hyper()
  .use(otel({ tracer: trace.getTracer("my-api"), recorder }))
  .get("/internal/latency", () => ok(recorder.snapshot()))
  .listen(3000)
```

Every request produces a span named after its method and route, with the
`http.request.method`, `http.route`, and `http.response.status_code` attributes.
`recorder.snapshot()` returns p50, p95, and p99 in milliseconds for each route.

## Performance gates in CI

```bash
hyper bench --tests --p50 250 --p95 800
```

Runs the in-process harness against every registered route (non-param
paths) and exits non-zero if any crosses the target. Wire this into CI
to catch latency regressions before deploy.
