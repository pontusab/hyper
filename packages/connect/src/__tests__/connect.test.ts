import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { type Message, create, createFileRegistry, toBinary } from "@bufbuild/protobuf"
import type { GenMessage, GenService } from "@bufbuild/protobuf/codegenv2"
import {
  DescriptorProtoSchema,
  FieldDescriptorProtoSchema,
  FieldDescriptorProto_Label,
  FieldDescriptorProto_Type,
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
  MethodDescriptorProtoSchema,
  MethodOptionsSchema,
  MethodOptions_IdempotencyLevel,
  ServiceDescriptorProtoSchema,
} from "@bufbuild/protobuf/wkt"
import {
  Code,
  ConnectError,
  createClient,
  createContextKey,
  createContextValues,
} from "@connectrpc/connect"
import { createFetchClient } from "@connectrpc/connect/protocol"
import { createTransport as createConnectTransport } from "@connectrpc/connect/protocol-connect"
import { createTransport as createGrpcWebTransport } from "@connectrpc/connect/protocol-grpc-web"
import { Hyper, HyperError, testApp, unauthorized } from "@hyper/core"
import {
  CONNECT_CORS_ALLOW_HEADERS,
  CONNECT_CORS_EXPOSE_HEADERS,
  connect,
  getHyperContext,
} from "../index.ts"

type GreetRequest = Message<"demo.v1.GreetRequest"> & { name: string }
type GreetResponse = Message<"demo.v1.GreetResponse"> & { greeting: string }
type GreetServiceDesc = GenService<{
  say: {
    methodKind: "unary"
    input: GenMessage<GreetRequest>
    output: GenMessage<GreetResponse>
  }
  ping: {
    methodKind: "unary"
    input: GenMessage<GreetRequest>
    output: GenMessage<GreetResponse>
  }
  watch: {
    methodKind: "server_streaming"
    input: GenMessage<GreetRequest>
    output: GenMessage<GreetResponse>
  }
}>

// Build a real Protobuf service descriptor (`demo.v1.GreetService`) with:
//   - Say(GreetRequest) -> GreetResponse              (unary)
//   - Ping(GreetRequest) -> GreetResponse             (unary, NO_SIDE_EFFECTS -> GET + POST)
//   - Watch(GreetRequest) -> stream GreetResponse     (server streaming)
function buildGreetService() {
  const file = create(FileDescriptorProtoSchema, {
    name: "demo/v1/greet.proto",
    package: "demo.v1",
    syntax: "proto3",
    messageType: [
      create(DescriptorProtoSchema, {
        name: "GreetRequest",
        field: [
          create(FieldDescriptorProtoSchema, {
            name: "name",
            number: 1,
            label: FieldDescriptorProto_Label.OPTIONAL,
            type: FieldDescriptorProto_Type.STRING,
            jsonName: "name",
          }),
        ],
      }),
      create(DescriptorProtoSchema, {
        name: "GreetResponse",
        field: [
          create(FieldDescriptorProtoSchema, {
            name: "greeting",
            number: 1,
            label: FieldDescriptorProto_Label.OPTIONAL,
            type: FieldDescriptorProto_Type.STRING,
            jsonName: "greeting",
          }),
        ],
      }),
    ],
    service: [
      create(ServiceDescriptorProtoSchema, {
        name: "GreetService",
        method: [
          create(MethodDescriptorProtoSchema, {
            name: "Say",
            inputType: ".demo.v1.GreetRequest",
            outputType: ".demo.v1.GreetResponse",
          }),
          create(MethodDescriptorProtoSchema, {
            name: "Ping",
            inputType: ".demo.v1.GreetRequest",
            outputType: ".demo.v1.GreetResponse",
            options: create(MethodOptionsSchema, {
              idempotencyLevel: MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS,
            }),
          }),
          create(MethodDescriptorProtoSchema, {
            name: "Watch",
            inputType: ".demo.v1.GreetRequest",
            outputType: ".demo.v1.GreetResponse",
            serverStreaming: true,
          }),
        ],
      }),
    ],
  })

  const registry = createFileRegistry(create(FileDescriptorSetSchema, { file: [file] }))
  const service = registry.getService("demo.v1.GreetService")
  if (!service) throw new Error("Failed to construct demo.v1.GreetService descriptor")
  const reqMsg = registry.getMessage("demo.v1.GreetRequest")!
  return {
    service: service as unknown as GreetServiceDesc,
    reqMsg: reqMsg as unknown as GenMessage<GreetRequest>,
  }
}

const { service: GreetService, reqMsg: GreetRequestSchema } = buildGreetService()

function makeConnectClient(appFetch: typeof fetch, baseUrl = "http://localhost", binary = false) {
  return createClient(
    GreetService,
    createConnectTransport({
      baseUrl,
      useBinaryFormat: binary,
      httpClient: createFetchClient(appFetch),
      interceptors: [],
      acceptCompression: [],
      sendCompression: null,
      compressMinBytes: 1024,
      readMaxBytes: 4 * 1024 * 1024,
      writeMaxBytes: 4 * 1024 * 1024,
    }),
  )
}

function makeGrpcWebClient(appFetch: typeof fetch, baseUrl = "http://localhost") {
  return createClient(
    GreetService,
    createGrpcWebTransport({
      baseUrl,
      useBinaryFormat: true,
      httpClient: createFetchClient(appFetch),
      interceptors: [],
      acceptCompression: [],
      sendCompression: null,
      compressMinBytes: 1024,
      readMaxBytes: 4 * 1024 * 1024,
      writeMaxBytes: 4 * 1024 * 1024,
    }),
  )
}

function frameConnectJson(obj: unknown): Uint8Array<ArrayBuffer> {
  const payload = new TextEncoder().encode(JSON.stringify(obj))
  const frame = new Uint8Array(5 + payload.byteLength)
  new DataView(frame.buffer).setUint32(1, payload.byteLength, false)
  frame.set(payload, 5)
  return frame
}

describe("@hyper/connect", () => {
  test("serves Connect JSON, Connect Protobuf binary, GET idempotent unary, and server streaming on the same port as REST", async () => {
    const api = new Hyper()
      .get("/health", () => ({ ok: true }))
      .use(
        connect({
          routes(router) {
            router.service(GreetService, {
              say(req) {
                return { greeting: `Hello, ${req.name}!` }
              },
              ping(req) {
                return { greeting: `pong:${req.name || "anon"}` }
              },
              async *watch(req) {
                for (let i = 1; i <= 3; i++) {
                  yield { greeting: `${req.name}#${i}` }
                }
              },
            })
          },
        }),
      )

    const inProcessFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      api.fetch(input instanceof Request ? input : new Request(input, init))) as typeof fetch

    // REST route coexists cleanly, unknown paths 404, wrong verb on POST-only RPC returns 405.
    const health = await api.fetch(new Request("http://localhost/health"))
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true })
    expect((await api.fetch(new Request("http://localhost/unknown"))).status).toBe(404)
    expect((await api.fetch(new Request("http://localhost/demo.v1.GreetService/Say"))).status).toBe(
      405,
    )

    // Connect JSON unary
    const jsonClient = makeConnectClient(inProcessFetch, "http://localhost", false)
    expect((await jsonClient.say({ name: "Hyper" })).greeting).toBe("Hello, Hyper!")

    // Connect binary Protobuf unary
    const binClient = makeConnectClient(inProcessFetch, "http://localhost", true)
    expect((await binClient.say({ name: "Protobuf" })).greeting).toBe("Hello, Protobuf!")

    // Connect GET idempotent unary
    const getRes = await api.fetch(
      new Request(
        `http://localhost/demo.v1.GreetService/Ping?connect=v1&encoding=json&message=${encodeURIComponent(JSON.stringify({ name: "get" }))}`,
      ),
    )
    expect(getRes.status).toBe(200)
    expect(await getRes.json()).toEqual({ greeting: "pong:get" })

    // Connect server streaming
    const streamed: string[] = []
    for await (const msg of jsonClient.watch({ name: "stream" })) {
      streamed.push(msg.greeting)
    }
    expect(streamed).toEqual(["stream#1", "stream#2", "stream#3"])

    // Live Bun.serve parity
    api.listen({ port: 0, hostname: "127.0.0.1", banner: false, drain: false })
    try {
      const baseUrl = `http://127.0.0.1:${api.server!.port}`
      const liveClient = makeConnectClient(fetch, baseUrl, true)
      expect((await liveClient.say({ name: "Bun" })).greeting).toBe("Hello, Bun!")
      const liveStream: string[] = []
      for await (const msg of liveClient.watch({ name: "live" })) {
        liveStream.push(msg.greeting)
      }
      expect(liveStream).toEqual(["live#1", "live#2", "live#3"])
    } finally {
      await api.close(false)
    }
  })

  test("serves gRPC-Web unary and server streaming with typed ConnectError status propagation", async () => {
    const api = new Hyper().use(
      connect({
        routes(router) {
          router.service(GreetService, {
            say(req) {
              if (!req.name) throw new ConnectError("name is required", Code.InvalidArgument)
              return { greeting: `gRPC-Web: ${req.name}` }
            },
            async *watch(req) {
              yield { greeting: `a:${req.name}` }
              yield { greeting: `b:${req.name}` }
            },
          })
        },
      }),
    )

    const inProcessFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      api.fetch(input instanceof Request ? input : new Request(input, init))) as typeof fetch
    const grpcWeb = makeGrpcWebClient(inProcessFetch)

    expect((await grpcWeb.say({ name: "World" })).greeting).toBe("gRPC-Web: World")

    const chunks: string[] = []
    for await (const msg of grpcWeb.watch({ name: "gw" })) {
      chunks.push(msg.greeting)
    }
    expect(chunks).toEqual(["a:gw", "b:gw"])

    let caught: unknown
    try {
      await grpcWeb.say({ name: "" })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(ConnectError)
    expect((caught as ConnectError).code).toBe(Code.InvalidArgument)
  })

  test("runs inside Hyper middleware, auth guards, security headers, decorate(), derive(), and contextValues", async () => {
    const kUser = createContextKey<string>("anonymous")
    let handlerCalls = 0

    const api = new Hyper({ security: { headers: true } })
      .decorate(() => ({ serviceName: "greeter-svc" }))
      .derive(({ req }) => ({ caller: req.headers.get("x-user") ?? "guest" }))
      .use(async ({ req, next }) => {
        if (req.headers.get("authorization") !== "Bearer secret-token") {
          return unauthorized({ code: "missing_token" })
        }
        return next()
      })
      .use(
        "/rpc",
        connect<{ serviceName: string; caller: string }>({
          contextValues: ({ ctx }) => createContextValues().set(kUser, ctx.caller),
          routes(router) {
            router.service(GreetService, {
              say(req, context) {
                handlerCalls++
                const hyperCtx = getHyperContext<{ serviceName: string; caller: string }>(context)
                return {
                  greeting: `${hyperCtx.serviceName}:${context.values.get(kUser)}:${req.name}`,
                }
              },
            })
          },
        }),
      )

    // Unauthenticated RPC is rejected by Hyper middleware BEFORE Connect runs.
    const unauth = await api.fetch(
      new Request("http://localhost/rpc/demo.v1.GreetService/Say", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Eve" }),
      }),
    )
    expect(unauth.status).toBe(401)
    expect(handlerCalls).toBe(0)

    // Authenticated RPC gets Hyper ctx, custom contextValues, and security headers.
    const authed = await api.fetch(
      new Request("http://localhost/rpc/demo.v1.GreetService/Say", {
        method: "POST",
        headers: {
          authorization: "Bearer secret-token",
          "content-type": "application/json",
          "x-user": "alice",
        },
        body: JSON.stringify({ name: "Bob" }),
      }),
    )
    expect(authed.status).toBe(200)
    expect(await authed.json()).toEqual({ greeting: "greeter-svc:alice:Bob" })
    expect(authed.headers.get("x-content-type-options")).toBe("nosniff")
    expect(handlerCalls).toBe(1)
  })

  test("redacts unexpected unary and mid-stream errors by default and maps HyperError statuses to Connect codes", async () => {
    const logged: Array<{ method: string; msg: string }> = []
    const api = new Hyper().use(
      connect({
        onError(err, methodPath) {
          logged.push({ method: methodPath, msg: err instanceof Error ? err.message : String(err) })
        },
        routes(router) {
          router.service(GreetService, {
            say(req) {
              if (req.name === "missing") {
                throw new HyperError({
                  status: 404,
                  code: "not_found",
                  message: "Greeter not found",
                })
              }
              throw new Error("SECRET_PG_DSN=postgres://admin:pw@internal:5432")
            },
            async *watch() {
              yield { greeting: "ok-before-boom" }
              throw new Error("SECRET_STREAM_KEY=sk_live_12345")
            },
          })
        },
      }),
    )

    const inProcessFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      api.fetch(input instanceof Request ? input : new Request(input, init))) as typeof fetch
    const client = makeConnectClient(inProcessFetch)

    // Intentional HyperError maps cleanly to Connect Code.NotFound with its client message.
    let notFoundErr: unknown
    try {
      await client.say({ name: "missing" })
    } catch (e) {
      notFoundErr = e
    }
    expect(notFoundErr).toBeInstanceOf(ConnectError)
    expect((notFoundErr as ConnectError).code).toBe(Code.NotFound)
    expect((notFoundErr as ConnectError).rawMessage).toBe("Greeter not found")

    // Unexpected Error is logged via onError and NEVER leaked onto the wire.
    let internalErr: unknown
    try {
      await client.say({ name: "crash" })
    } catch (e) {
      internalErr = e
    }
    expect(internalErr).toBeInstanceOf(ConnectError)
    expect((internalErr as ConnectError).code).toBe(Code.Internal)
    expect((internalErr as ConnectError).rawMessage).toBe("Internal server error")
    expect((internalErr as ConnectError).message).not.toContain("SECRET_PG_DSN")

    // Mid-stream unexpected Error is also redacted before reaching the stream client.
    const received: string[] = []
    let streamErr: unknown
    try {
      for await (const msg of client.watch({ name: "stream" })) {
        received.push(msg.greeting)
      }
    } catch (e) {
      streamErr = e
    }
    expect(received).toEqual(["ok-before-boom"])
    expect(streamErr).toBeInstanceOf(ConnectError)
    expect((streamErr as ConnectError).code).toBe(Code.Internal)
    expect((streamErr as ConnectError).rawMessage).toBe("Internal server error")
    expect((streamErr as ConnectError).message).not.toContain("SECRET_STREAM_KEY")

    expect(logged).toEqual([
      {
        method: "/demo.v1.GreetService/Say",
        msg: "SECRET_PG_DSN=postgres://admin:pw@internal:5432",
      },
      { method: "/demo.v1.GreetService/Watch", msg: "SECRET_STREAM_KEY=sk_live_12345" },
    ])
  })

  test("supports options.prefix mounting cleanly", async () => {
    const api = new Hyper().use(
      connect({
        prefix: "/v2/rpc/",
        routes(router) {
          router.service(GreetService, {
            say: (req) => ({ greeting: `prefixed:${req.name}` }),
          })
        },
      }),
    )

    const res = await api.fetch(
      new Request("http://localhost/v2/rpc/demo.v1.GreetService/Say", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "ok" }),
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ greeting: "prefixed:ok" })
  })

  test("fails fast with 415 on native application/grpc (and +proto) while allowing gRPC-Web and Connect", async () => {
    let calls = 0
    const api = new Hyper().use(
      connect({
        routes(router) {
          router.service(GreetService, {
            say(req) {
              calls++
              return { greeting: req.name }
            },
          })
        },
      }),
    )

    const payload = toBinary(GreetRequestSchema, create(GreetRequestSchema, { name: "grpc" }))
    for (const ct of [
      "application/grpc",
      "application/grpc+proto",
      "application/grpc+proto; charset=utf-8",
    ]) {
      const res = await api.fetch(
        new Request("http://localhost/demo.v1.GreetService/Say", {
          method: "POST",
          headers: { "content-type": ct },
          body: payload,
        }),
      )
      expect(res.status).toBe(415)
      const body = (await res.json()) as { error: { code: string; message: string } }
      expect(body.error.code).toBe("grpc_trailers_unsupported")
      expect(body.error.message).toContain("HTTP/2 response trailers")
    }
    expect(calls).toBe(0)
  })

  test("enforces maxBytes for declared Content-Length (413) and streamed bodies (Connect resource_exhausted)", async () => {
    let calls = 0
    const api = new Hyper().use(
      connect({
        maxBytes: 32,
        routes(router) {
          router.service(GreetService, {
            say(req) {
              calls++
              return { greeting: req.name }
            },
          })
        },
      }),
    )

    const oversized = JSON.stringify({ name: "x".repeat(128) })
    const declaredRes = await api.fetch(
      new Request("http://localhost/demo.v1.GreetService/Say", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(oversized.length),
        },
        body: oversized,
      }),
    )
    expect(declaredRes.status).toBe(413)
    expect(calls).toBe(0)

    // Streamed body without Content-Length maps limitBody 413 to Connect `resource_exhausted` (HTTP 429), never 500.
    const streamed = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(oversized))
        controller.close()
      },
    })
    const streamedRes = await api.fetch(
      new Request("http://localhost/demo.v1.GreetService/Say", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: streamed,
      }),
    )
    expect(streamedRes.status).toBe(429)
    const body = (await streamedRes.json()) as { code: string }
    expect(body.code).toBe("resource_exhausted")
    expect(calls).toBe(0)
  })

  test("aborts in-flight Connect streams on app.dispose() and isolates shutdown state across testApp() clones", async () => {
    let signalAborted = false
    let started!: () => void
    const startedReady = new Promise<void>((r) => {
      started = r
    })

    const api = new Hyper().use(
      connect({
        routes(router) {
          router.service(GreetService, {
            say: (req) => ({ greeting: `alive:${req.name}` }),
            async *watch(_req, context) {
              yield { greeting: "first" }
              started()
              await new Promise<void>((resolve) => {
                if (context.signal.aborted) {
                  signalAborted = true
                  resolve()
                  return
                }
                context.signal.addEventListener(
                  "abort",
                  () => {
                    signalAborted = true
                    resolve()
                  },
                  { once: true },
                )
              })
            },
          })
        },
      }),
    )

    // Disposing an isolated testApp() clone must NOT abort the parent app's shutdown signal.
    const clone = testApp(api)
    const cloneRes = await clone.fetch(
      new Request("http://localhost/demo.v1.GreetService/Say", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "clone" }),
      }),
    )
    expect(cloneRes.status).toBe(200)
    await clone.dispose()

    // Parent app still serves cleanly and its own stream aborts when the parent closes.
    const res = await api.fetch(
      new Request("http://localhost/demo.v1.GreetService/Watch", {
        method: "POST",
        headers: {
          "content-type": "application/connect+json",
          "connect-protocol-version": "1",
        },
        body: frameConnectJson({ name: "watch" }),
      }),
    )
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    await reader.read()
    await startedReady

    await api.close(false)
    expect(signalAborted).toBe(true)
    await reader.cancel().catch(() => {})
  })

  test("bundles cleanly for Cloudflare Workers (workerd) with zero node:*, Buffer, or Bun.* imports", async () => {
    const dir = await mkdtemp(join(import.meta.dir, "../../.tmp-workerd-"))
    try {
      const entry = join(dir, "worker.ts")
      await writeFile(
        entry,
        `import { Hyper } from "@hyper/core"\nimport { cloudflare } from "@hyper/core/cloudflare"\nimport { connect } from "../src/index.ts"\nconst api = new Hyper().use(cloudflare()).use(connect({ routes() {} }))\nexport default cloudflare.serve(api)\n`,
      )
      const built = await Bun.build({
        entrypoints: [entry],
        minify: true,
        target: "browser",
        conditions: ["workerd", "worker"],
        metafile: true,
      })
      expect(built.success).toBe(true)
      const code = await built.outputs[0]!.text()
      const out = Object.values(built.metafile!.outputs)[0]!
      const kept = Object.entries(out.inputs)
        .filter(([, info]) => info.bytesInOutput > 0)
        .map(([p]) => p)
      expect(kept.some((p) => p.endsWith("platform/web.ts"))).toBe(true)
      for (const dropped of [
        "platform/bun.ts",
        "platform/node.ts",
        "runtime/bun-routes.ts",
        "runtime/server.ts",
        "adapters/bun.ts",
        "adapters/node.ts",
      ]) {
        expect(kept.some((p) => p.endsWith(dropped))).toBe(false)
      }
      expect(/from\s*["']node:/.test(code)).toBe(false)
      expect(/\bBuffer\b/.test(code)).toBe(false)
      expect(code).not.toContain("Bun.CookieMap")
      expect(code).not.toContain("Bun.hash")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("validates options at startup and exposes frozen CORS header constants", () => {
    expect(() => connect({ prefix: "rpc", routes() {} })).toThrow(TypeError)
    expect(() => connect({ maxBytes: 0, routes() {} })).toThrow(RangeError)
    expect(() => connect({ maxBytes: -1, routes() {} })).toThrow(RangeError)
    expect(() => connect({ maxBytes: 1.5, routes() {} })).toThrow(RangeError)

    expect(() =>
      getHyperContext({ values: createContextValues() } as Parameters<typeof getHyperContext>[0]),
    ).toThrow("Hyper context is unavailable")

    expect(Object.isFrozen(CONNECT_CORS_ALLOW_HEADERS)).toBe(true)
    expect(Object.isFrozen(CONNECT_CORS_EXPOSE_HEADERS)).toBe(true)
    expect(CONNECT_CORS_ALLOW_HEADERS).toContain("Connect-Protocol-Version")
    expect(CONNECT_CORS_EXPOSE_HEADERS).toContain("Grpc-Status")
  })
})
