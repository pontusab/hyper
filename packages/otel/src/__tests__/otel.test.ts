import { describe, expect, test } from "bun:test"
import { app, route } from "@hyper/core"
import { SloRecorder, otel } from "../index.ts"

describe("@hyper/otel", () => {
  test("records duration samples to the SLO recorder", async () => {
    const rec = new SloRecorder()
    const r = route
      .get("/slow")
      .use(otel({ recorder: rec }))
      .handle(async () => {
        await new Promise((res) => setTimeout(res, 5))
        return "ok"
      })
    const a = app({ routes: [r] })
    for (let i = 0; i < 3; i++) await a.fetch(new Request("http://local/slow"))
    const snap = rec.snapshot()
    expect(snap["/slow"]?.count).toBe(3)
    expect(snap["/slow"]?.p99).toBeGreaterThan(0)
  })

  test("creates spans with stable OTel HTTP semantic conventions when a tracer is provided", async () => {
    const ended: {
      name: string
      status?: number
      attrs: Record<string, unknown>
    }[] = []
    const tracer = {
      startSpan(name: string, options?: { attributes?: Record<string, unknown> }) {
        const attrs: Record<string, unknown> = { ...(options?.attributes ?? {}) }
        const span = {
          setAttribute(k: string, v: unknown) {
            attrs[k] = v
          },
          setStatus(s: { code: number }) {
            span.status = s.code
          },
          end() {
            ended.push({ name, status: span.status, attrs })
          },
          status: 0,
        }
        return span
      },
    }
    const r = route
      .get("/t")
      .use(otel({ tracer }))
      .handle(() => "ok")
    const a = app({ routes: [r] })
    await a.fetch(new Request("http://local/t"))
    expect(ended[0]?.name).toBe("GET /t")
    expect(ended[0]?.status).toBe(1)
    expect(ended[0]?.attrs["http.request.method"]).toBe("GET")
    expect(ended[0]?.attrs["http.route"]).toBe("/t")
    expect(ended[0]?.attrs["url.full"]).toBe("http://local/t")
    expect(ended[0]?.attrs["http.response.status_code"]).toBe(200)

    const r404 = route
      .get("/missing")
      .use(otel({ tracer }))
      .handle(() => new Response("nope", { status: 404 }))
    const r500 = route
      .get("/boom")
      .use(otel({ tracer }))
      .handle(() => new Response("fail", { status: 500 }))
    const b = app({ routes: [r404, r500] })
    await b.fetch(new Request("http://local/missing"))
    await b.fetch(new Request("http://local/boom"))
    expect(ended[1]?.attrs["http.response.status_code"]).toBe(404)
    expect(ended[1]?.status).toBe(1)
    expect(ended[2]?.attrs["http.response.status_code"]).toBe(500)
    expect(ended[2]?.status).toBe(2)
  })
})
