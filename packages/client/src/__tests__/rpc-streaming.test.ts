/**
 * End-to-end runtime, security, and compile-time type tests for:
 * - Typed SSE streaming (`sse()` and `sseJson()`) in `createRpcClient`
 * - Typed WebSocket `.subscribe()` and bounded `RpcWebSocket`
 * - Discriminated per-status `Result` unions (`TypedResponse` & `.responses()`)
 */

import { describe, expect, test } from "bun:test"
import {
  Hyper,
  type SseEvent,
  type StandardSchemaV1,
  conflict,
  created,
  notFound,
  ok,
  route,
  sse,
  sseJson,
  unauthorized,
} from "@hyper/core"
import { createRpcClient } from "../rpc.ts"
import { parseSseStream } from "../sse.ts"
import { fetchTransport } from "../transport.ts"
import { RpcWebSocket } from "../ws.ts"

/** Minimal Standard Schema v1 helper for tests. */
function makeSchema<Out, In = Out>(
  parse: (v: unknown) => { ok: true; value: Out } | { ok: false; message: string },
): StandardSchemaV1<In, Out> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate(value) {
        const res = parse(value)
        return res.ok ? { value: res.value } : { issues: [{ message: res.message }] }
      },
    },
  }
}

const StrRecord = <K extends string>(key: K) =>
  makeSchema<Record<K, string>>((v) => {
    if (
      typeof v === "object" &&
      v !== null &&
      typeof (v as Record<string, unknown>)[key] === "string"
    ) {
      return {
        ok: true,
        value: { [key]: (v as Record<string, string>)[key]! } as Record<K, string>,
      }
    }
    return { ok: false, message: `expected object with string ${key}` }
  })

const UserSchema = makeSchema<{ id: string; name: string }>((v) => {
  const o = v as Record<string, unknown>
  if (o && typeof o.id === "string" && typeof o.name === "string") {
    return { ok: true, value: { id: o.id, name: o.name } }
  }
  return { ok: false, message: "invalid user" }
})

const NotFoundSchema = makeSchema<{ missingId: string; code: "user_not_found" }>((v) => {
  const o = v as Record<string, unknown>
  if (o && typeof o.missingId === "string" && o.code === "user_not_found") {
    return { ok: true, value: { missingId: o.missingId, code: "user_not_found" } }
  }
  return { ok: false, message: "invalid not_found" }
})

const ChatMsgSchema = makeSchema<{ text: string }>((v) => {
  const o = v as Record<string, unknown>
  if (o && typeof o.text === "string") return { ok: true, value: { text: o.text } }
  return { ok: false, message: "expected { text: string }" }
})

const ChatReplySchema = makeSchema<{ from: string; text: string; room: string }>((v) => {
  const o = v as Record<string, unknown>
  if (o && typeof o.from === "string" && typeof o.text === "string" && typeof o.room === "string") {
    return { ok: true, value: { from: o.from, text: o.text, room: o.room } }
  }
  return { ok: false, message: "invalid reply" }
})

type StreamEvent =
  | { readonly event: "token"; readonly data: { readonly text: string }; readonly id?: string }
  | { readonly event: "done"; readonly data: { readonly total: number }; readonly id?: string }

function buildTestApp() {
  const realtime = new Hyper().ws("/chat/:room", {
    query: StrRecord("user"),
    message: ChatMsgSchema,
    response: ChatReplySchema,
    onMessage({ ws, params, query, message }) {
      ws.send(JSON.stringify({ from: query.user, text: message.text, room: params.room }))
    },
  })

  const statusRoute = route
    .get("/declared/:id")
    .responses({ 200: UserSchema, 404: NotFoundSchema })
    .handle(({ params }) => {
      const id = (params as { id: string }).id
      if (id === "missing") {
        return new Response(JSON.stringify({ missingId: id, code: "user_not_found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ id, name: `User ${id}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })

  return new Hyper()
    .get("/sse/text", () =>
      sse(
        (async function* (): AsyncGenerator<SseEvent<string>> {
          yield { id: "1", event: "tick", data: "42" }
          yield { id: "2", data: "hello\nworld" }
        })(),
      ),
    )
    .get("/sse/json", ({ query }) => {
      const auth = (query as { auth?: string }).auth
      if (auth === "bad") {
        return unauthorized({ code: "bad_token" as const, reason: "expired" })
      }
      return sseJson<StreamEvent>(
        (async function* () {
          yield { event: "token", id: "1", data: { text: "hel" } }
          yield { event: "token", id: "2", data: { text: "lo" } }
          yield { event: "done", id: "3", data: { total: 2 } }
        })(),
      )
    })
    .post("/sse/chat", { body: ChatMsgSchema }, ({ body }) =>
      sseJson(
        (async function* () {
          for (const word of body.text.split(" ")) {
            yield { event: "chunk" as const, data: { word } }
          }
        })(),
      ),
    )
    .get("/sse/malformed", () => {
      const enc = new TextEncoder()
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode("data: {not-json}\n\n"))
            c.close()
          },
        }),
        {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "x-hyper-sse-encoding": "json",
          },
        },
      )
    })
    .get("/sse/oversized", () =>
      sse(
        (async function* () {
          yield { data: "x".repeat(4096) }
        })(),
      ),
    )
    .get("/sse/endless", ({ req }) =>
      sse(
        (async function* () {
          let i = 0
          while (!req.signal.aborted && i < 10_000) {
            yield { id: String(i), data: `msg-${i}` }
            i++
            await Bun.sleep(5)
          }
        })(),
      ),
    )
    .ws("/ws/echo", {
      message: ChatMsgSchema,
      onMessage({ message }) {
        return { echoed: message.text, length: message.text.length }
      },
    })
    .ws("/ws/burst", {
      response: makeSchema<{ seq: number }>((v) => ({ ok: true, value: v as { seq: number } })),
      open({ ws }) {
        for (let i = 0; i < 25; i++) ws.send(JSON.stringify({ seq: i }))
      },
    })
    .ws("/ws/proto", {
      subprotocols: ["chat.v1"],
      open({ ws }) {
        ws.send(JSON.stringify({ proto: "chat.v1" }))
      },
    })
    .use("/realtime", realtime)
    .get("/subscribe", () => ({ ok: true, kind: "static-subscribe" }))
    .get("/subscribe/:id", ({ params }) => ({ id: params.id }))
    .get("/items/:id", ({ params }) => {
      if (params.id === "missing") {
        return notFound({ code: "item_missing" as const, missingId: params.id })
      }
      if (params.id === "dup") {
        return conflict({ code: "item_conflict" as const, existingId: "existing-1" })
      }
      if (params.id === "new") {
        return created({ id: "new-1", created: true as const })
      }
      return ok({ id: params.id, title: `Item ${params.id}` })
    })
    .get(
      "/opts-responses/:id",
      { responses: { 200: UserSchema, 404: NotFoundSchema } },
      ({ params }) => {
        if (params.id === "missing") {
          return new Response(JSON.stringify({ missingId: params.id, code: "user_not_found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          })
        }
        return new Response(JSON.stringify({ id: params.id, name: `Opt ${params.id}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      },
    )
    .get(
      "/proto-error",
      () =>
        new Response('{"code":"bad","__proto__":{"polluted":true},"name":"Hijacked","extra":123}', {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    )
    .get("/error-only/:id", { responses: { 404: NotFoundSchema } }, ({ params }) => {
      if (params.id === "missing") {
        return new Response(JSON.stringify({ missingId: params.id, code: "user_not_found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })
    .delete("/empty", () => null)
    .get("/sse/mixed-default", () =>
      sseJson<
        | { readonly event: "token"; readonly data: { readonly text: string } }
        | { readonly data: { readonly ping: number } }
      >(
        (async function* () {
          yield { event: "token", data: { text: "a" } }
          yield { data: { ping: 1 } }
        })(),
      ),
    )
    .use(statusRoute)
}

type TestApp = ReturnType<typeof buildTestApp>

describe("createRpcClient typed SSE streaming", () => {
  test("sse() streams verbatim text without coercing numeric strings over Bun.serve and app.fetch()", async () => {
    const app = buildTestApp()
    const srv = app.listen({ port: 0, hostname: "127.0.0.1" })
    const baseUrl = `http://127.0.0.1:${srv.server!.port}`
    try {
      const liveApi = createRpcClient<TestApp>(fetchTransport({ baseUrl }))
      const inProcApi = createRpcClient<TestApp>(
        fetchTransport({
          baseUrl: "http://hyper.local",
          fetch: (input, init) => app.fetch(new Request(input, init)),
        }),
      )

      for (const api of [liveApi, inProcApi]) {
        const stream = await api.sse.text.get()
        const events = []
        for await (const ev of stream) {
          const textData: string = ev.data
          events.push({ type: ev.type, data: textData, id: ev.id })
        }
        expect(events).toEqual([
          { type: "tick", data: "42", id: "1" },
          { type: "message", data: "hello\nworld", id: "2" },
        ])
      }
    } finally {
      await srv.close(false)
    }
  })

  test("sseJson() decodes discriminated JSON event unions on GET and POST routes", async () => {
    const app = buildTestApp()
    const srv = app.listen({ port: 0, hostname: "127.0.0.1" })
    const baseUrl = `http://127.0.0.1:${srv.server!.port}`
    try {
      const api = createRpcClient<TestApp>(fetchTransport({ baseUrl }))
      const stream = await api.sse.json.get()
      let combined = ""
      let total = 0
      for await (const ev of stream) {
        if (ev.type === "token") {
          combined += ev.data.text
        } else if (ev.type === "done") {
          total = ev.data.total
        }
      }
      expect(combined).toBe("hello")
      expect(total).toBe(2)

      const chatStream = await api.sse.chat.post({ body: { text: "typed streaming works" } })
      const words: string[] = []
      for await (const ev of chatStream) {
        words.push(ev.data.word)
      }
      expect(words).toEqual(["typed", "streaming", "works"])
    } finally {
      await srv.close(false)
    }
  })

  test("SSE non-2xx errors return narrowed Result in resultTypes: true and throw in default mode", async () => {
    const app = buildTestApp()
    const apiThrow = createRpcClient<TestApp>(
      fetchTransport({
        baseUrl: "http://hyper.local",
        fetch: (input, init) => app.fetch(new Request(input, init)),
      }),
    )
    const apiRes = createRpcClient<TestApp>(
      fetchTransport({
        baseUrl: "http://hyper.local",
        fetch: (input, init) => app.fetch(new Request(input, init)),
      }),
      { resultTypes: true },
    )

    await expect(apiThrow.sse.json.get({ query: { auth: "bad" } })).rejects.toThrow()

    const errRes = await apiRes.sse.json.get({ query: { auth: "bad" } })
    expect(errRes.ok).toBe(false)
    if (!errRes.ok && errRes.status === 401) {
      const reason: string = errRes.error.reason
      expect(reason).toBe("expired")
      expect(errRes.error.code).toBe("bad_token")
    } else {
      throw new Error("expected 401 error branch")
    }

    const okRes = await apiRes.sse.json.get()
    expect(okRes.ok).toBe(true)
    if (okRes.ok) {
      expect(okRes.status).toBe(200)
      const received: string[] = []
      for await (const ev of okRes.data) {
        if (ev.type === "token") received.push(ev.data.text)
      }
      expect(received).toEqual(["hel", "lo"])
    }
  })

  test("rejects malformed JSON SSE frames, enforces maxEventBytes cap, and cleans up on break/abort", async () => {
    const app = buildTestApp()
    const srv = app.listen({ port: 0, hostname: "127.0.0.1" })
    const baseUrl = `http://127.0.0.1:${srv.server!.port}`
    try {
      const api = createRpcClient<TestApp>(fetchTransport({ baseUrl }))

      // Malformed JSON frame throws cleanly rather than returning raw string as typed object.
      await expect(
        (async () => {
          const s = await api.sse.malformed.get<AsyncGenerator<unknown>>()
          for await (const _ev of s) {
            // should throw on first frame
          }
        })(),
      ).rejects.toThrow(/failed to parse JSON/)

      // maxEventBytes DoS cap enforced through RPC call options.
      await expect(
        (async () => {
          const s = await api.sse.oversized.get({ maxEventBytes: 256 })
          for await (const _ev of s) {
            // should throw before yielding oversized frame
          }
        })(),
      ).rejects.toThrow(/maxEventBytes/)

      // Early break tears down stream cleanly without hanging.
      const endless = await api.sse.endless.get()
      const seen: string[] = []
      for await (const ev of endless) {
        seen.push(ev.data)
        if (seen.length === 2) break
      }
      expect(seen).toEqual(["msg-0", "msg-1"])

      // AbortSignal cancels an active stream cleanly.
      const ac = new AbortController()
      const aborted = await api.sse.endless.get({ signal: ac.signal })
      let count = 0
      try {
        for await (const _ev of aborted) {
          count++
          if (count === 1) ac.abort()
        }
      } catch {
        // AbortError is expected when signal aborts in-flight read.
      }
      expect(count).toBeGreaterThanOrEqual(1)

      // Trailing CR-only delimiter (\r\r) flushes cleanly at EOF.
      const crRes = new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("data: hello\r\r"))
            c.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
      const crEvents = []
      for await (const ev of parseSseStream(crRes)) crEvents.push(ev)
      expect(crEvents).toEqual([{ type: "message", data: "hello" }])
    } finally {
      await srv.close(false)
    }
  })
})

describe("createRpcClient typed WebSockets (.subscribe)", () => {
  test("infers params, query, client message, and server reply types over live Bun.serve", async () => {
    const app = buildTestApp()
    const srv = app.listen({ port: 0, hostname: "127.0.0.1" })
    const baseUrl = `http://127.0.0.1:${srv.server!.port}`
    try {
      const api = createRpcClient<TestApp>(fetchTransport({ baseUrl }))

      // Inferred onMessage return type on /ws/echo + pre-open send buffering.
      expect(api.ws.echo.subscribe.method).toBe("WS")
      expect(api.ws.echo.subscribe.path).toBe("/ws/echo")

      const echoWs = api.ws.echo.subscribe()
      echoWs.send({ text: "hyper" })
      const received: Array<{ echoed: string; length: number }> = []
      for await (const msg of echoWs) {
        received.push(msg)
        echoWs.close()
      }
      expect(received).toEqual([{ echoed: "hyper", length: 5 }])

      // Sub-app mounted .ws() route with :room param + required query + response schema + .on() listener.
      const chatWs = api.realtime.chat({ room: "general" }).subscribe({ query: { user: "ada" } })
      const got = await new Promise<{ from: string; text: string; room: string }>((resolve) => {
        const off = chatWs.on("message", (msg) => {
          off()
          resolve(msg)
        })
        chatWs.send({ text: "hello room" })
      })
      expect(got).toEqual({ from: "ada", text: "hello room", room: "general" })
      chatWs.close()

      // Subprotocol negotiation via protocols option.
      const protoWs = api.ws.proto.subscribe({ protocols: "chat.v1" })
      for await (const msg of protoWs) {
        expect(msg).toEqual({ proto: "chat.v1" })
        protoWs.close()
      }

      // Static /subscribe and /subscribe/:id HTTP routes coexist cleanly with WS .subscribe().
      expect(await api.subscribe.get()).toEqual({ ok: true, kind: "static-subscribe" })
      expect(await api.subscribe({ id: "42" }).get()).toEqual({ id: "42" })
    } finally {
      await srv.close(false)
    }
  })

  test("enforces bounded maxQueueSize cap, CSWSH Origin protection, and safe wsUrl / path segments", async () => {
    const app = buildTestApp()
    const srv = app.listen({ port: 0, hostname: "127.0.0.1" })
    const baseUrl = `http://127.0.0.1:${srv.server!.port}`
    try {
      const api = createRpcClient<TestApp>(fetchTransport({ baseUrl }))

      // Bounded async iterator queue fails closed on overflow instead of growing unbounded.
      const burstWs = api.ws.burst.subscribe({ maxQueueSize: 3 })
      const iter = burstWs[Symbol.asyncIterator]()
      // Give the server time to push 25 frames before the client pulls.
      await Bun.sleep(40)
      await expect(
        (async () => {
          while (true) {
            const next = await iter.next()
            if (next.done) break
          }
        })(),
      ).rejects.toThrow(/maxQueueSize/)

      // Throwing custom decode() rejects iterator cleanly instead of uncaughtException / hang.
      const badDecodeWs = api.ws.echo.subscribe({
        decode() {
          throw new Error("bad_frame_decode")
        },
      })
      badDecodeWs.send({ text: "trigger" })
      await expect(
        (async () => {
          for await (const _msg of badDecodeWs) {
            // should reject on decode throw
          }
        })(),
      ).rejects.toThrow(/bad_frame_decode/)

      // Failed handshake (404) rejects async iteration instead of silent empty EOF.
      const missingWs = new RpcWebSocket(`ws://127.0.0.1:${srv.server!.port}/ws/does-not-exist`)
      await expect(
        (async () => {
          for await (const _msg of missingWs) {
            // should reject on handshake failure
          }
        })(),
      ).rejects.toThrow(/connection failed before open/)

      // CSWSH: foreign Origin rejected by server before upgrade.
      const foreignRes = await fetch(`${baseUrl}/ws/echo`, {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
          origin: "https://evil.example",
        },
      })
      expect(foreignRes.status).toBe(403)

      // Path traversal blocked before opening WebSocket.
      expect(() =>
        api.realtime.chat({ room: "../admin" }).subscribe({ query: { user: "a" } }),
      ).toThrow(/invalid path segment/)

      // wsUrl() rejects protocol-relative paths and unsupported schemes.
      const t = fetchTransport({ baseUrl })
      expect(t.wsUrl!("/ws/echo?a=1")).toBe(`ws://127.0.0.1:${srv.server!.port}/ws/echo?a=1`)
      expect(fetchTransport({ baseUrl: "https://api.example.com" }).wsUrl!("/ws")).toBe(
        "wss://api.example.com/ws",
      )
      expect(() => t.wsUrl!("//evil.com/ws")).toThrow(/protocol-relative/)
      expect(() => fetchTransport({ baseUrl: "" }).wsUrl!("javascript:alert(1)")).toThrow(
        /unsupported URL scheme/,
      )
    } finally {
      await srv.close(false)
    }
  })
})

describe("createRpcClient discriminated per-status Result unions", () => {
  test("narrows 200 | 201 | 404 | 409 | undeclared errors cleanly at runtime and compile time", async () => {
    const app = buildTestApp()
    const api = createRpcClient<TestApp>(
      fetchTransport({
        baseUrl: "http://hyper.local",
        fetch: (input, init) => app.fetch(new Request(input, init)),
      }),
      { resultTypes: true },
    )

    const r200 = await api.items({ id: "42" }).get()
    expect(r200).toEqual({ ok: true, status: 200, data: { id: "42", title: "Item 42" } })
    if (r200.ok && r200.status === 200) {
      const title: string = r200.data.title
      expect(title).toBe("Item 42")
    } else {
      throw new Error("expected 200")
    }

    const r201 = await api.items({ id: "new" }).get()
    expect(r201).toEqual({ ok: true, status: 201, data: { id: "new-1", created: true } })
    if (r201.ok && r201.status === 201) {
      const flag: true = r201.data.created
      expect(flag).toBe(true)
    } else {
      throw new Error("expected 201")
    }

    const r404 = await api.items({ id: "missing" }).get()
    expect(r404.ok).toBe(false)
    if (!r404.ok && r404.status === 404) {
      const missingId: string = r404.error.missingId
      expect(missingId).toBe("missing")
      expect(r404.error.code).toBe("item_missing")
    } else {
      throw new Error("expected 404")
    }

    const r409 = await api.items({ id: "dup" }).get()
    expect(r409.ok).toBe(false)
    if (!r409.ok && r409.status === 409) {
      const existingId: string = r409.error.existingId
      expect(existingId).toBe("existing-1")
    } else {
      throw new Error("expected 409")
    }

    // RouteBuilder.responses() & RouteOpts.responses propagate into StatusResult even when handler returns untyped Response.
    for (const call of [
      () => api.declared({ id: "missing" }).get(),
      () => api["opts-responses"]({ id: "missing" }).get(),
    ]) {
      const res = await call()
      if (!res.ok && res.status === 404) {
        const missingId: string = res.error.missingId
        expect(missingId).toBe("missing")
      } else {
        throw new Error("expected narrowed 404 from .responses()")
      }
    }

    const okDeclared = await api.declared({ id: "7" }).get()
    if (okDeclared.ok && okDeclared.status === 200) {
      const name: string = okDeclared.data.name
      expect(name).toBe("User 7")
    } else {
      throw new Error("expected narrowed 200 from .responses()")
    }

    // Prototype pollution guard in extractError() & Error.name protection in throwing mode.
    const protoRes = await api["proto-error"].get()
    expect(protoRes.ok).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    if (!protoRes.ok) {
      expect((protoRes.error as unknown as Record<string, unknown>).extra).toBe(123)
    }
    const throwApi = createRpcClient<TestApp>(
      fetchTransport({
        baseUrl: "http://hyper.local",
        fetch: (input, init) => app.fetch(new Request(input, init)),
      }),
    )
    try {
      await throwApi["proto-error"].get()
      throw new Error("expected throw")
    } catch (e) {
      expect(e).toBeInstanceOf(Error)
      expect((e as Error).name).toBe("Error")
    }

    // Error-only .responses({ 404 }) preserves both ok: true and narrowed 404 branch.
    const errOnlyOk = await api["error-only"]({ id: "1" }).get()
    expect(errOnlyOk.ok).toBe(true)
    const errOnly404 = await api["error-only"]({ id: "missing" }).get()
    if (!errOnly404.ok && errOnly404.status === 404) {
      const missingId: string = errOnly404.error.missingId
      expect(missingId).toBe("missing")
    } else {
      throw new Error("expected narrowed 404 on error-only .responses()")
    }

    // Null-returning handler narrows status to 204 in StatusResult.
    const emptyRes = await api.empty.delete()
    expect(emptyRes.ok).toBe(true)
    if (emptyRes.ok) {
      const status204: 204 = emptyRes.status
      expect(status204).toBe(204)
    }

    // Omitted `event` on sseJson union narrows to "message" so `ev.type === "token"` narrows `ev.data`.
    const mixed = await api.sse["mixed-default"].get()
    if (mixed.ok) {
      for await (const ev of mixed.data) {
        if (ev.type === "token") {
          const t: string = ev.data.text
          expect(t).toBe("a")
        } else {
          const p: number = ev.data.ping
          expect(p).toBe(1)
        }
      }
    }

    // Compile-time negative checks for status narrowing, SSE types, and WS message types.
    const _compileChecks = async () => {
      const res = await api.items({ id: "x" }).get()
      if (!res.ok && res.status === 404) {
        const _ok: string = res.error.missingId
        void _ok
        // @ts-expect-error 404 branch narrows exclusively to the 404 payload, not 409's existingId
        void res.error.existingId
      }
      if (!res.ok && res.status === 500) {
        const _msg: string = res.error.message
        void _msg
        // @ts-expect-error undeclared 500 falls back to HyperRpcError, not 404's missingId
        void res.error.missingId
      }

      const ws = api.ws.echo.subscribe()
      // @ts-expect-error message must match ChatMsgSchema ({ text: string })
      ws.send({ text: 123 })

      const stream = await api.sse.json.get()
      if (stream.ok) {
        for await (const ev of stream.data) {
          if (ev.type === "token") {
            const _t: string = ev.data.text
            void _t
            // @ts-expect-error token event does not have total
            void ev.data.total
          }
        }
      }
    }
    expect(typeof _compileChecks).toBe("function")
  })
})
