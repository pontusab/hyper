import { describe, expect, test } from "bun:test"
import {
  Hyper,
  getRequestId as getCoreRequestId,
  middlewareTag,
  ok,
  setRequestId,
} from "@hyper/core"
import { contextStorage, getContext, getRequest, getRequestId, tryGetContext } from "../index.ts"

async function deepHelper(): Promise<{
  id: string | undefined
  url: string
  ctxId: string | undefined
}> {
  await Bun.sleep(2)
  return {
    id: getRequestId(),
    url: getRequest().url,
    ctxId: getContext().requestId,
  }
}

describe("@hyper/context-storage", () => {
  test("propagates ctx, req, and generated UUIDv7 requestId across concurrent async calls", async () => {
    const app = new Hyper().use(contextStorage()).get("/trace", async () => ok(await deepHelper()))

    const [r1, r2] = await Promise.all([
      app.fetch(new Request("http://local/trace?n=1")),
      app.fetch(
        new Request("http://local/trace?n=2", { headers: { "x-request-id": "req_custom_42" } }),
      ),
    ])

    const b1 = (await r1.json()) as { id: string; url: string; ctxId: string }
    const b2 = (await r2.json()) as { id: string; url: string; ctxId: string }

    expect(b1.id).toBeTruthy()
    expect(b1.id).toBe(b1.ctxId)
    expect(r1.headers.get("x-request-id")).toBe(b1.id)
    expect(b1.url).toContain("n=1")

    expect(b2.id).toBe("req_custom_42")
    expect(r2.headers.get("x-request-id")).toBe("req_custom_42")
    expect(b2.url).toContain("n=2")
  })

  test("rejects unsafe incoming request IDs and throws outside active request", async () => {
    expect(tryGetContext()).toBeUndefined()
    expect(() => getContext()).toThrow(/outside of an active request/)

    const app = new Hyper().use(contextStorage()).get("/id", ({ ctx }) => ok({ id: ctx.requestId }))

    const res = await app.fetch(
      new Request("http://local/id", { headers: { "x-request-id": 'bad "quoted" id' } }),
    )
    const body = (await res.json()) as { id: string }
    // A random ID can contain "bad", which is valid hex.
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/)
  })

  test("reuses existing core request ID, handles immutable headers, and tags middleware", async () => {
    const app = new Hyper()
      .use(({ ctx, next }) => {
        setRequestId(ctx, "preexisting-core-id")
        return next()
      })
      .use(contextStorage())
      .get("/id", ({ ctx }) =>
        ok({ ctxId: ctx.requestId, coreId: getCoreRequestId(ctx), alsId: getRequestId() }),
      )
      .get("/redir", () => Response.redirect("https://example.com/", 302))

    const res = await app.fetch(new Request("http://local/id"))
    expect(await res.json()).toEqual({
      ctxId: "preexisting-core-id",
      coreId: "preexisting-core-id",
      alsId: "preexisting-core-id",
    })
    expect(res.headers.get("x-request-id")).toBe("preexisting-core-id")

    const redir = await app.fetch(new Request("http://local/redir"))
    expect(redir.status).toBe(302)
    expect(redir.headers.get("x-request-id")).toBe("preexisting-core-id")

    expect(middlewareTag(contextStorage())).toBe("@hyper/context-storage")
  })
})
