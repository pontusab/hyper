import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { Hyper, HyperError, setRequestId } from "@hyper/core"
import * as Sentry from "@sentry/bun"
import { sentry } from "../index.ts"

const events: Sentry.ErrorEvent[] = []
Sentry.init({
  dsn: "https://public@sentry.test/1",
  defaultIntegrations: false,
  beforeSend(event) {
    events.push(event)
    return null
  },
})
const stderr = spyOn(console, "error").mockImplementation(() => {})
afterAll(async () => {
  stderr.mockRestore()
  await Sentry.close(0)
})
beforeEach(() => {
  events.length = 0
})

const get = async (app: { fetch: (r: Request) => Response | Promise<Response> }, path: string) => {
  const res = await app.fetch(new Request(`http://local${path}`))
  await Sentry.flush(100)
  return res
}

describe("@hyper/sentry", () => {
  test("reports an unexpected error under the route's pattern, with the user you return", async () => {
    const app = new Hyper()
      .use(sentry(Sentry, { user: ({ req }) => ({ id: req.headers.get("x-user") ?? "u1" }) }))
      .get("/users/:id", () => {
        throw new Error("boom")
      })
    expect((await get(app, "/users/42?token=secret")).status).toBe(500)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      transaction: "GET /users/:id",
      user: { id: "u1" },
      exception: {
        values: [{ value: "boom", mechanism: { type: "auto.http.hyper", handled: false } }],
      },
    })
    expect(JSON.stringify(events[0])).not.toContain("secret")
    expect(stderr).toHaveBeenCalled()
  })

  test("skips the caller's mistakes and what you ignore", async () => {
    const app = new Hyper()
      .use(sentry(Sentry, { ignore: (e) => e instanceof TypeError }))
      .get("/missing", () => {
        throw new HyperError({ status: 404, message: "no" })
      })
      .get("/ignored", () => {
        throw new TypeError("skip me")
      })
      .get("/down", () => {
        throw new HyperError({ status: 503, message: "down" })
      })
    await get(app, "/missing")
    await get(app, "/nowhere")
    await get(app, "/ignored")
    expect(events).toHaveLength(0)
    await get(app, "/down")
    expect(events).toHaveLength(1)
  })

  test("one error's user doesn't stick to the next", async () => {
    const app = new Hyper()
      .use(sentry(Sentry, { user: ({ req }) => (req.url.includes("/a") ? { id: "ada" } : null) }))
      .get("/a", () => {
        throw new Error("a")
      })
      .get("/b", () => {
        throw new Error("b")
      })
    await get(app, "/a")
    await get(app, "/b")
    expect(events.map((e) => e.user?.id)).toEqual(["ada", undefined])
  })

  test("names the active root span and sets http.route on matched routes", async () => {
    const attrs: Record<string, unknown> = {}
    let spanName = ""
    const fakeSpan = {
      setAttribute(k: string, v: unknown) {
        attrs[k] = v
      },
    } as unknown as Sentry.Span
    const sdk = {
      ...Sentry,
      getActiveSpan: () => fakeSpan,
      getRootSpan: (s: Sentry.Span) => s,
      updateSpanName: (_s: Sentry.Span, name: string) => {
        spanName = name
      },
    }
    const app = new Hyper().use(sentry(sdk)).get("/orders/:id", () => ({ ok: true }))
    expect((await app.fetch(new Request("http://local/orders/99"))).status).toBe(200)
    expect(spanName).toBe("GET /orders/:id")
    expect(attrs["http.route"]).toBe("/orders/:id")
  })

  test("a broken user callback doesn't lose the report or reach the caller", async () => {
    const app = new Hyper()
      .use(
        sentry(Sentry, {
          user: () => {
            throw new Error("callback failed")
          },
        }),
      )
      .get("/x", () => {
        throw new Error("boom")
      })
    const res = await get(app, "/x")
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain("callback failed")
    expect(events.map((e) => e.exception?.values?.[0]?.value)).toEqual(["boom"])
  })

  test("attaches request_id tag from both ctx.requestId and setRequestId(ctx, ...)", async () => {
    const appWithCtxId = new Hyper()
      .derive(() => ({ requestId: "req_from_ctx" }))
      .use(sentry(Sentry))
      .get("/boom", () => {
        throw new Error("ctx-boom")
      })

    await get(appWithCtxId, "/boom")
    expect(events).toHaveLength(1)
    expect(events[0]?.tags?.request_id).toBe("req_from_ctx")

    events.length = 0
    const appWithWeakMapId = new Hyper()
      .use({
        name: "req-id-setter",
        request: {
          before({ ctx }) {
            setRequestId(ctx, "req_from_weakmap")
          },
        },
      })
      .use(sentry(Sentry))
      .get("/boom", () => {
        throw new Error("wm-boom")
      })

    await get(appWithWeakMapId, "/boom")
    expect(events).toHaveLength(1)
    expect(events[0]?.tags?.request_id).toBe("req_from_weakmap")
  })

  test("ignores 413 body-limit errors", async () => {
    const app = new Hyper({ security: { bodyLimitBytes: 32 } })
      .use(sentry(Sentry))
      .post("/upload", ({ body }) => ({ body }))
      .get("/bun-413", () => {
        throw new Error("Request body exceeded maxRequestBodySize")
      })

    const r1 = await app.fetch(
      new Request("http://local/upload", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: "x".repeat(200) }),
      }),
    )
    expect(r1.status).toBe(413)

    await get(app, "/bun-413")
    await Sentry.flush(100)
    expect(events).toHaveLength(0)
  })
})
