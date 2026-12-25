import { describe, expect, test } from "bun:test"
import { Hyper, HyperError, middlewareTag, ok } from "@hyper/core"
import {
  AlwaysOnSampler,
  BasicTracerProvider,
  InMemorySpanExporter,
  ParentBasedSampler,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { otel, traceHeaders } from "../index.ts"
import { parseTraceparent } from "../propagation.ts"

const TRACE = "0af7651916cd43dd8448eb211c80319c"
const PARENT = "b7ad6b7169203331"
const sampled = { traceparent: `00-${TRACE}-${PARENT}-01`, tracestate: "vendor=abc,other=1" }

/** The real SDK, so this breaks if its context format ever changes. */
function setup(acceptTraceparent?: boolean) {
  const exporter = new InMemorySpanExporter()
  const provider = new BasicTracerProvider({
    sampler: new ParentBasedSampler({ root: new AlwaysOnSampler() }),
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  })
  const tracer = provider.getTracer("test")
  const app = new Hyper()
    .use(otel({ tracer, ...(acceptTraceparent !== undefined && { acceptTraceparent }) }))
    .get("/", (c) => ok(traceHeaders(c)))
    .get("/fail", () => {
      throw new HyperError({ status: 503, message: "down" })
    })
  const send = async (headers: Record<string, string> = {}, path = "/") => {
    const res = await app.fetch(new Request(`http://local${path}`, { headers }))
    return (await res.json()) as Record<string, string>
  }
  return { send, spans: () => exporter.getFinishedSpans() }
}

describe("trace propagation with the OpenTelemetry SDK", () => {
  test("ignores untrusted inbound traceparent by default (safe for public APIs)", async () => {
    const { send, spans } = setup()
    const out = await send(sampled)
    const span = spans()[0]!
    expect(span.parentSpanContext).toBeUndefined()
    expect(span.spanContext().traceId).not.toBe(TRACE)
    expect(out.traceparent).toContain(span.spanContext().traceId)
    expect(out.tracestate).toBeUndefined()

    // Untrusted caller sending -00 cannot suppress sampling under the default config.
    const outUnsampled = await send({ traceparent: `00-${TRACE}-${PARENT}-00` })
    expect(spans()).toHaveLength(2)
    expect(outUnsampled.traceparent).toEndWith("-01")
  })

  test("continues the caller's trace when acceptTraceparent: true is explicitly opted in", async () => {
    const { send, spans } = setup(true)
    const out = await send(sampled)
    const span = spans()[0]!
    expect(span.spanContext().traceId).toBe(TRACE)
    expect(span.parentSpanContext?.spanId).toBe(PARENT)
    expect(span.parentSpanContext?.isRemote).toBe(true)
    expect(span.kind).toBe(1)
    expect(out.traceparent).toBe(`00-${TRACE}-${span.spanContext().spanId}-01`)
    expect(out.tracestate).toBe("vendor=abc,other=1")
  })

  test("respects the caller's decision not to sample when acceptTraceparent: true", async () => {
    const { send, spans } = setup(true)
    const out = await send({ traceparent: `00-${TRACE}-${PARENT}-00` })
    expect(spans()).toHaveLength(0)
    expect(out.traceparent).toEndWith("-00")
  })

  test("starts a new trace without a valid header, or when turned off", async () => {
    for (const [accept, headers] of [
      [undefined, {}],
      [true, {}],
      [true, { traceparent: "junk" }],
      [false, sampled],
    ] as const) {
      const { send, spans } = setup(accept)
      const out = await send(headers)
      const span = spans()[0]!
      expect(span.parentSpanContext).toBeUndefined()
      expect(span.spanContext().traceId).not.toBe(TRACE)
      expect(out.traceparent).toContain(span.spanContext().traceId)
    }
  })

  test("a thrown error ends the span as failed", async () => {
    const { send, spans } = setup()
    await send({}, "/fail")
    expect(spans()[0]!.status.code).toBe(2)
    expect(spans()[0]!.events[0]?.name).toBe("exception")
  })
})

describe("traceHeaders without a tracer", () => {
  test("refuses untrusted inbound traceparent by default, and forwards only when explicitly opted in", () => {
    const req = (headers: Record<string, string>) => new Request("http://local/", { headers })
    expect(traceHeaders({ req: req(sampled) })).toEqual({})
    expect(traceHeaders({ req: req(sampled) }, { trustIncoming: true })).toEqual(sampled)
    expect(traceHeaders({ req: req({}) }, { trustIncoming: true })).toEqual({})
  })

  test("sanitizes tracestate fallback and honors acceptTraceparent without a tracer", async () => {
    const req = new Request("http://local/", {
      headers: {
        traceparent: sampled.traceparent,
        tracestate: "bad-entry, vendor=abc , empty=",
      },
    })
    expect(traceHeaders({ req }, { trustIncoming: true })).toEqual({
      traceparent: sampled.traceparent,
      tracestate: "vendor=abc",
    })

    const oversized = new Request("http://local/", {
      headers: {
        traceparent: sampled.traceparent,
        tracestate: `k=${"a".repeat(600)}`,
      },
    })
    expect(traceHeaders({ req: oversized }, { trustIncoming: true })).toEqual({
      traceparent: sampled.traceparent,
    })

    const defaultApp = new Hyper().use(otel()).get("/", (c) => ok(traceHeaders(c)))
    const defaultRes = await defaultApp.fetch(new Request("http://local/", { headers: sampled }))
    expect(await defaultRes.json()).toEqual({})

    const optInApp = new Hyper()
      .use(otel({ acceptTraceparent: true }))
      .get("/", (c) => ok(traceHeaders(c)))
    const optInRes = await optInApp.fetch(new Request("http://local/", { headers: sampled }))
    expect(await optInRes.json()).toEqual(sampled)

    expect(middlewareTag(otel())).toBe("@hyper/otel")
  })
})

describe("parseTraceparent", () => {
  test.each([
    null,
    "",
    `00-${TRACE}-${PARENT}`,
    `00-${TRACE.toUpperCase()}-${PARENT}-01`,
    `00-${"0".repeat(32)}-${PARENT}-01`,
    `00-${TRACE}-${"0".repeat(16)}-01`,
    `ff-${TRACE}-${PARENT}-01`,
    `00-${TRACE}-${PARENT}-01-extra`,
  ])("refuses %p", (header) => {
    expect(parseTraceparent(header)).toBeNull()
  })

  test("accepts future versions with extra fields", () => {
    expect(parseTraceparent(`01-${TRACE}-${PARENT}-03-extra`)).toEqual({
      traceId: TRACE,
      spanId: PARENT,
      traceFlags: 1,
    })
  })
})
