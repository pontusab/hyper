/**
 * Pure Web Standards cross-runtime conformance app & assertion runner.
 *
 * Intentionally imports only `@hyper/core` (zero `bun:test`, zero `node:*`, zero `Bun.*`)
 * so the exact same contract matrix runs identically across:
 *   1. Bun `app.fetch()` (JIT + `--aot`)
 *   2. Bun `.listen()` / `Bun.serve` (native routes + JS Trie fallback, JIT + `--aot`)
 *   3. Node.js `app.fetch()`, `node.serve()`, and `node.createListener()` (real `node`)
 *   4. Cloudflare Workers `cloudflare.serve()` (compiled `workerd` bundle in V8 & Miniflare)
 */

import {
  Hyper,
  HyperError,
  type StandardSchemaV1,
  clientIp,
  deriveRequest,
  noContent,
  originalRequest,
  route,
  sse,
  text,
  timingSafeEqualStr,
} from "@hyper/core"

export interface ConformanceAppHandle {
  readonly app: Hyper
  readonly deferredEvents: string[]
  readonly resetDeferred: () => void
}

export interface ConformanceRunOptions {
  /** Expected `clientIp(req)` value for this transport (`"127.0.0.1"`, `"203.0.113.42"`, or `null`). */
  readonly expectedIp: string | null
  /** True when the transport can send a chunked `ReadableStream` without `Content-Length`. */
  readonly supportsStreamedBody?: boolean
  /** True when the transport sends a real `Request` object directly (e.g. `app.fetch` / `worker.fetch`). */
  readonly isDirectFetch?: boolean
  /** Optional custom headers to include on every request (e.g. `cf-connecting-ip`). */
  readonly extraHeaders?: Readonly<Record<string, string>>
  /** Callback to await/drain deferred tasks after the suite (e.g. `waitUntil` promises or `srv.close`). */
  readonly drainDeferred?: () => Promise<void>
}

export type ConformanceTransport = (path: string, init?: RequestInit) => Promise<Response>

const WEBHOOK_SECRET = "hyper-conformance-webhook-secret"

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Conformance assertion failed: ${msg}`)
}

function assertEq<T>(actual: T, expected: T, label: string): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) {
    throw new Error(`Conformance assertion failed [${label}]:\n  expected: ${e}\n  actual:   ${a}`)
  }
}

async function signHmacHex(secret: string, bytes: Uint8Array): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes as BufferSource))
  let hex = ""
  for (let i = 0; i < sig.length; i++) {
    hex += sig[i]!.toString(16).padStart(2, "0")
  }
  return hex
}

const itemSchema: StandardSchemaV1<unknown, { readonly name: string }> = {
  "~standard": {
    version: 1,
    vendor: "conformance",
    validate(input) {
      const name = (input as { name?: unknown } | null)?.name
      if (typeof name === "string" && name.length >= 2) return { value: { name } }
      return { issues: [{ message: "name must be at least 2 chars", path: ["name"] }] }
    },
  },
}

/** Build the canonical Hyper app exercised identically across every runtime target. */
export function buildConformanceApp(): ConformanceAppHandle {
  const deferredEvents: string[] = []

  const mountedHyperSub = new Hyper()
    .get("/info", ({ req, defer }) => {
      defer(() => {
        deferredEvents.push("mount-sub-get")
      })
      return { sub: "get", ip: clientIp(req) }
    })
    .post("/echo", { rawBody: true }, async ({ req, defer }) => {
      const body = await req.text()
      defer(() => {
        deferredEvents.push("mount-sub-post")
      })
      return { sub: "post", body, ip: clientIp(req) }
    })

  const useSub = new Hyper()
    .derive(() => ({ subTag: "derived-sub" }))
    .post("/raw", { rawBody: true }, async ({ req, ctx, defer }) => {
      const body = await req.text()
      defer(() => {
        deferredEvents.push("use-sub-raw")
      })
      return { body, subTag: ctx.subTag, ip: clientIp(req) }
    })

  let seenRootReq: Request | null = null

  const api = new Hyper({
    security: { headers: true, bodyLimitBytes: 256 },
    validationErrorStatus: 422,
    onValidationError({ error }) {
      const code = "code" in error ? error.code : "validation_failed"
      return new Response(JSON.stringify({ customValidation: true, code }), {
        status: error.status,
        headers: { "content-type": "application/json; charset=utf-8", "x-val-hook": "1" },
      })
    },
  })
    .use({
      name: "before-param-guard",
      request: {
        before({ req, params }) {
          seenRootReq = req
          if (params?.item === "blocked") {
            return new Response(JSON.stringify({ blocked: true }), {
              status: 403,
              headers: { "content-type": "application/json; charset=utf-8" },
            })
          }
          return undefined
        },
      },
    })
    .get("/ping", () => "pong")
    .get("/empty", () => noContent())
    .get("/users/:id", ({ params }) => ({ id: params.id }))
    .get("/files/:name.:ext", ({ params }) => ({ name: params.name, ext: params.ext }))
    .get("/search", ({ query }) => ({ q: (query as Record<string, string | undefined>).q ?? "" }))
    .use(route.get("/static").staticJson({ static: true }))
    .post("/echo", ({ body }) => ({ echoed: body }))
    .post("/form", ({ body }) => ({ form: body }))
    .post("/upload", { bodyLimitBytes: 2048 }, async ({ body }) => {
      const fd = body as FormData
      const file = fd.get("file") as File
      return {
        name: fd.get("name"),
        fileName: file.name,
        fileText: await file.text(),
      }
    })
    .post("/raw", { rawBody: true }, async ({ req, defer }) => {
      const bytes = Array.from(new Uint8Array(await req.arrayBuffer()))
      defer(() => {
        deferredEvents.push("raw")
      })
      return {
        bytes,
        method: req.method,
        signature: req.headers.get("x-signature"),
        ip: clientIp(req),
        redirect: req.redirect,
      }
    })
    .post("/raw-clone", { rawBody: true }, async ({ req }) => {
      const clonedBytes = Array.from(new Uint8Array(await req.clone().arrayBuffer()))
      const directBytes = Array.from(new Uint8Array(await req.arrayBuffer()))
      return {
        clonedBytes,
        directBytes,
        sameRoot: seenRootReq !== null && originalRequest(req) === seenRootReq,
      }
    })
    .post("/raw-formdata", { rawBody: true, bodyLimitBytes: 2048 }, async ({ req }) => {
      const fd = await req.formData()
      const file = fd.get("file") as File
      return { tag: fd.get("tag"), fileText: await file.text() }
    })
    .post("/double-read", { rawBody: true }, async ({ req }) => {
      const first = await req.text()
      let threw = false
      try {
        await req.text()
      } catch (err) {
        threw = err instanceof TypeError
      }
      return { first, threw }
    })
    .get("/redirect-immutable", () => Response.redirect("https://example.com/dest", 302))
    .get(
      "/binary",
      () =>
        new Response(new Uint8Array([0, 1, 2, 255]), {
          headers: { "content-type": "application/octet-stream" },
        }),
    )
    .get(
      "/stream-body",
      () =>
        new Response(
          makeStream([new TextEncoder().encode("chunk-1:"), new TextEncoder().encode("chunk-2")]),
          { headers: { "content-type": "text/plain; charset=utf-8" } },
        ),
    )
    .use("/sub", useSub)
    .post("/webhook", { rawBody: true }, async ({ req, defer }) => {
      const raw = new Uint8Array(await req.arrayBuffer())
      const sig = req.headers.get("x-webhook-sig") ?? ""
      const expected = await signHmacHex(WEBHOOK_SECRET, raw)
      if (!timingSafeEqualStr(sig, expected)) {
        throw new HyperError({ status: 401, code: "invalid_signature", message: "Bad signature." })
      }
      defer(() => {
        deferredEvents.push("webhook-ok")
      })
      return noContent()
    })
    .get("/derive-req", ({ req }) => {
      const headers = new Headers(req.headers)
      headers.set("x-derived", "get-ok")
      const next = deriveRequest(req, { headers })
      return {
        derived: next.headers.get("x-derived"),
        orig: next.headers.get("x-orig"),
        ip: clientIp(next),
      }
    })
    .post("/derive-req", { rawBody: true }, async ({ req }) => {
      const headers = new Headers(req.headers)
      headers.set("x-derived", "post-ok")
      const next = deriveRequest(req, { headers })
      return {
        derived: next.headers.get("x-derived"),
        orig: next.headers.get("x-orig"),
        body: await next.text(),
        ip: clientIp(next),
      }
    })
    .mount("/mounted", async (req) => {
      const u = new URL(req.url)
      const body = req.method === "POST" ? await req.text() : null
      return Response.json({
        path: u.pathname,
        query: u.search,
        method: req.method,
        body,
        ip: clientIp(req),
      })
    })
    .mount(
      "/mounted-keep",
      (req) => {
        const u = new URL(req.url)
        return Response.json({ path: u.pathname, ip: clientIp(req) })
      },
      { stripPrefix: false },
    )
    .mount("/mounted-sub", mountedHyperSub)
    .get("/cookies", ({ cookies }) => {
      const prev = cookies().get("seen")
      cookies().set("a", "1", { httpOnly: true })
      cookies().set("b", "2", { sameSite: "strict", path: "/cookies" })
      return { prev }
    })
    .get(
      "/mw-header",
      {
        use: [
          async ({ next }) => {
            const res = (await next()) as Response
            res.headers.set("x-mw", "ok")
            return res
          },
        ],
      },
      () => text("mw-ok"),
    )
    .get("/guard/:item", ({ params }) => ({ allowed: params.item }))
    .get(
      "/secret-boom",
      { meta: { headers: { "cache-control": "no-store" } } },
      ({ responseHeaders }) => {
        responseHeaders.set("cache-control", "public, max-age=60")
        throw new Error("db_secret_password_999")
      },
    )
    .get("/client-err", () => {
      throw new HyperError({ status: 409, code: "conflict", message: "Already exists." })
    })
    .post("/validated", { body: itemSchema }, ({ body }) => ({ ok: body.name }))
    .get("/sse", () =>
      sse(
        (async function* () {
          yield { event: "tick", data: "1" }
          yield { event: "tick", data: "2" }
        })(),
        { keepAliveMs: 0 },
      ),
    )

  return {
    app: api,
    deferredEvents,
    resetDeferred() {
      deferredEvents.length = 0
    },
  }
}

function makeStream(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
}

/** Run the full conformance assertion matrix against any transport. */
export async function runConformanceSuite(
  handle: ConformanceAppHandle,
  rawTransport: ConformanceTransport,
  opts: ConformanceRunOptions,
): Promise<void> {
  handle.resetDeferred()

  const send = (path: string, init: RequestInit = {}): Promise<Response> => {
    if (!opts.extraHeaders) return rawTransport(path, init)
    const headers = new Headers(init.headers)
    for (const [k, v] of Object.entries(opts.extraHeaders)) {
      if (!headers.has(k)) headers.set(k, v)
    }
    return rawTransport(path, { ...init, headers })
  }

  // 1. Routing & HTTP basics
  const rPing = await send("/ping")
  assertEq(rPing.status, 200, "GET /ping status")
  assertEq(await rPing.text(), "pong", "GET /ping body")
  assertEq(rPing.headers.get("x-content-type-options"), "nosniff", "GET /ping nosniff")
  assertEq(rPing.headers.get("server"), null, "GET /ping server stripped")

  const rHead = await send("/ping", { method: "HEAD" })
  assertEq(rHead.status, 200, "HEAD /ping status")
  if (!opts.isDirectFetch) {
    assertEq(await rHead.text(), "", "HEAD /ping body")
  }

  const rEmpty = await send("/empty")
  assertEq(rEmpty.status, 204, "GET /empty status")

  const rUser = await send("/users/42")
  assertEq(rUser.status, 200, "GET /users/42 status")
  assertEq(await rUser.json(), { id: "42" }, "GET /users/42 json")

  const rMixed = await send("/files/report.pdf")
  assertEq(rMixed.status, 200, "GET /files/report.pdf status")
  assertEq(await rMixed.json(), { name: "report", ext: "pdf" }, "GET /files/report.pdf json")

  const rSearch = await send("/search?q=hyper")
  assertEq(rSearch.status, 200, "GET /search status")
  assertEq(await rSearch.json(), { q: "hyper" }, "GET /search json")

  const rStatic = await send("/static")
  assertEq(rStatic.status, 200, "GET /static status")
  assertEq(await rStatic.json(), { static: true }, "GET /static json")
  assertEq(rStatic.headers.get("x-content-type-options"), "nosniff", "GET /static nosniff")

  const r404 = await send("/does-not-exist")
  assertEq(r404.status, 404, "404 status")
  assertEq(r404.headers.get("x-content-type-options"), "nosniff", "404 nosniff")

  const r405 = await send("/ping", { method: "DELETE" })
  assertEq(r405.status, 405, "405 status")
  assert((r405.headers.get("allow") ?? "").includes("GET"), "405 Allow includes GET")

  // 2. Body parsing & security boundaries
  const rEcho = await send("/echo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hello: "world" }),
  })
  assertEq(rEcho.status, 200, "POST /echo status")
  assertEq(await rEcho.json(), { echoed: { hello: "world" } }, "POST /echo json")

  const rVnd = await send("/echo", {
    method: "POST",
    headers: { "content-type": "application/vnd.api+json" },
    body: JSON.stringify({ api: 1 }),
  })
  assertEq(rVnd.status, 200, "POST /echo +json status")
  assertEq(await rVnd.json(), { echoed: { api: 1 } }, "POST /echo +json body")

  const rProto = await send("/echo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"__proto__":{"polluted":true}}',
  })
  assertEq(rProto.status, 400, "proto pollution rejected")

  const rBadJson = await send("/echo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{bad",
  })
  assertEq(rBadJson.status, 400, "invalid JSON rejected")

  const rTooBig = await send("/echo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pad: "x".repeat(400) }),
  })
  assertEq(rTooBig.status, 413, "oversized JSON rejected with 413")

  const rForm = await send("/form", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "a=1&b=two",
  })
  assertEq(rForm.status, 200, "POST /form status")
  assertEq(await rForm.json(), { form: { a: "1", b: "two" } }, "POST /form json")

  const fd = new FormData()
  fd.set("name", "doc")
  fd.set("file", new File(["hello"], "a.txt", { type: "text/plain" }))
  const rUpload = await send("/upload", { method: "POST", body: fd })
  assertEq(rUpload.status, 200, "POST /upload multipart status")
  assertEq(
    await rUpload.json(),
    { name: "doc", fileName: "a.txt", fileText: "hello" },
    "POST /upload multipart json",
  )

  // 3. rawBody: true (buffered, streamed, over-limit, clone, signed webhook, deriveRequest)
  const rawInit: RequestInit = {
    method: "POST",
    headers: { "x-signature": "sig-1" },
    body: new Uint8Array([0, 255, 42]),
    ...(opts.isDirectFetch ? { redirect: "manual" as const } : {}),
  }
  const rRaw = await send("/raw", rawInit)
  assertEq(rRaw.status, 200, "POST /raw status")
  assertEq(
    await rRaw.json(),
    {
      bytes: [0, 255, 42],
      method: "POST",
      signature: "sig-1",
      ip: opts.expectedIp,
      redirect: opts.isDirectFetch ? "manual" : "follow",
    },
    "POST /raw json",
  )

  if (opts.supportsStreamedBody !== false) {
    const rRawStream = await send("/raw", {
      method: "POST",
      headers: { "x-signature": "stream-sig" },
      body: makeStream([new Uint8Array([1, 2]), new Uint8Array([3, 4])]),
      duplex: "half",
    } as RequestInit)
    assertEq(rRawStream.status, 200, "POST /raw streamed status")
    assertEq(
      await rRawStream.json(),
      {
        bytes: [1, 2, 3, 4],
        method: "POST",
        signature: "stream-sig",
        ip: opts.expectedIp,
        redirect: "follow",
      },
      "POST /raw streamed json",
    )

    const rRawStreamBig = await send("/raw", {
      method: "POST",
      body: makeStream([new Uint8Array(200), new Uint8Array(100)]),
      duplex: "half",
    } as RequestInit)
    assertEq(rRawStreamBig.status, 413, "POST /raw streamed over-limit 413")
  }

  const rRawBig = await send("/raw", {
    method: "POST",
    body: new Uint8Array(257),
  })
  assertEq(rRawBig.status, 413, "POST /raw Content-Length over-limit 413")

  const rRawClone = await send("/raw-clone", {
    method: "POST",
    body: new Uint8Array([9, 8, 7]),
  })
  assertEq(rRawClone.status, 200, "POST /raw-clone status")
  assertEq(
    await rRawClone.json(),
    { clonedBytes: [9, 8, 7], directBytes: [9, 8, 7], sameRoot: true },
    "POST /raw-clone json",
  )

  const rawFd = new FormData()
  rawFd.set("tag", "raw-upload")
  rawFd.set("file", new File(["raw-file-bytes"], "b.txt", { type: "text/plain" }))
  const rRawFd = await send("/raw-formdata", { method: "POST", body: rawFd })
  assertEq(rRawFd.status, 200, "POST /raw-formdata status")
  assertEq(
    await rRawFd.json(),
    { tag: "raw-upload", fileText: "raw-file-bytes" },
    "POST /raw-formdata json",
  )

  const rEmptyJson = await send("/echo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "",
  })
  assertEq(rEmptyJson.status, 200, "POST /echo empty body 200")

  const rEmptyRaw = await send("/raw", {
    method: "POST",
    headers: { "x-signature": "empty" },
    body: "",
  })
  assertEq(rEmptyRaw.status, 200, "POST /raw empty body 200")
  assertEq((await rEmptyRaw.json()).bytes, [], "POST /raw empty bytes")

  const rDoubleRead = await send("/double-read", { method: "POST", body: "once" })
  assertEq(rDoubleRead.status, 200, "POST /double-read status")
  assertEq(await rDoubleRead.json(), { first: "once", threw: true }, "POST /double-read json")

  const rRedir = await send("/redirect-immutable", { redirect: "manual" })
  assertEq(rRedir.status, 302, "Response.redirect status")
  assertEq(rRedir.headers.get("location"), "https://example.com/dest", "Response.redirect location")
  assertEq(rRedir.headers.get("x-content-type-options"), "nosniff", "Response.redirect nosniff")

  const rBin = await send("/binary")
  assertEq(rBin.status, 200, "GET /binary status")
  assertEq(
    Array.from(new Uint8Array(await rBin.arrayBuffer())),
    [0, 1, 2, 255],
    "GET /binary bytes",
  )

  const rStreamBody = await send("/stream-body")
  assertEq(rStreamBody.status, 200, "GET /stream-body status")
  assertEq(await rStreamBody.text(), "chunk-1:chunk-2", "GET /stream-body text")

  const rUseSub = await send("/sub/raw", { method: "POST", body: "via-use-sub" })
  assertEq(rUseSub.status, 200, "POST /sub/raw status")
  assertEq(
    await rUseSub.json(),
    { body: "via-use-sub", subTag: "derived-sub", ip: opts.expectedIp },
    "POST /sub/raw json",
  )

  const webhookPayload = new TextEncoder().encode('{"event":"invoice.paid"}')
  const validSig = await signHmacHex(WEBHOOK_SECRET, webhookPayload)
  const rHookOk = await send("/webhook", {
    method: "POST",
    headers: { "x-webhook-sig": validSig, "content-type": "application/json" },
    body: webhookPayload,
  })
  assertEq(rHookOk.status, 204, "signed webhook valid 204")

  const rHookBad = await send("/webhook", {
    method: "POST",
    headers: { "x-webhook-sig": validSig, "content-type": "application/json" },
    body: new TextEncoder().encode('{"event":"tampered"}'),
  })
  assertEq(rHookBad.status, 401, "signed webhook tampered 401")

  const rDeriveGet = await send("/derive-req", { headers: { "x-orig": "yes" } })
  assertEq(rDeriveGet.status, 200, "GET /derive-req status")
  assertEq(
    await rDeriveGet.json(),
    { derived: "get-ok", orig: "yes", ip: opts.expectedIp },
    "GET /derive-req json",
  )

  const rDerivePost = await send("/derive-req", {
    method: "POST",
    headers: { "x-orig": "yes" },
    body: "derived-body",
  })
  assertEq(rDerivePost.status, 200, "POST /derive-req status")
  assertEq(
    await rDerivePost.json(),
    { derived: "post-ok", orig: "yes", body: "derived-body", ip: opts.expectedIp },
    "POST /derive-req json",
  )

  // 4. app.mount() (GET, exact, POST buffered, POST streamed, stripPrefix:false, mounted Hyper sub-app)
  const rMountGet = await send("/mounted/hello?k=v")
  assertEq(rMountGet.status, 200, "GET /mounted/hello status")
  assertEq(
    await rMountGet.json(),
    { path: "/hello", query: "?k=v", method: "GET", body: null, ip: opts.expectedIp },
    "GET /mounted/hello json",
  )

  const rMountExact = await send("/mounted")
  assertEq(rMountExact.status, 200, "GET /mounted exact status")
  assertEq(
    await rMountExact.json(),
    { path: "/", query: "", method: "GET", body: null, ip: opts.expectedIp },
    "GET /mounted exact json",
  )

  const rMountPost = await send("/mounted/echo", { method: "POST", body: "mounted-body" })
  assertEq(rMountPost.status, 200, "POST /mounted/echo status")
  assertEq(
    await rMountPost.json(),
    { path: "/echo", query: "", method: "POST", body: "mounted-body", ip: opts.expectedIp },
    "POST /mounted/echo json",
  )

  if (opts.supportsStreamedBody !== false) {
    const rMountStream = await send("/mounted/echo", {
      method: "POST",
      body: makeStream([new TextEncoder().encode("streamed-mount")]),
      duplex: "half",
    } as RequestInit)
    assertEq(rMountStream.status, 200, "POST /mounted/echo streamed status")
    assertEq(
      await rMountStream.json(),
      { path: "/echo", query: "", method: "POST", body: "streamed-mount", ip: opts.expectedIp },
      "POST /mounted/echo streamed json",
    )
  }

  const rMountKeep = await send("/mounted-keep/hello")
  assertEq(rMountKeep.status, 200, "GET /mounted-keep/hello status")
  assertEq(
    await rMountKeep.json(),
    { path: "/mounted-keep/hello", ip: opts.expectedIp },
    "GET /mounted-keep/hello json",
  )

  const rMountSubGet = await send("/mounted-sub/info")
  assertEq(rMountSubGet.status, 200, "GET /mounted-sub/info status")
  assertEq(await rMountSubGet.json(), { sub: "get", ip: opts.expectedIp }, "GET /mounted-sub/info")

  const rMountSubPost = await send("/mounted-sub/echo", { method: "POST", body: "from-parent" })
  assertEq(rMountSubPost.status, 200, "POST /mounted-sub/echo status")
  assertEq(
    await rMountSubPost.json(),
    { sub: "post", body: "from-parent", ip: opts.expectedIp },
    "POST /mounted-sub/echo",
  )

  // 5. Cookies, middleware, before-hook short-circuit, error headers & redaction, validation
  const rCookies = await send("/cookies", { headers: { cookie: "seen=prior" } })
  assertEq(rCookies.status, 200, "GET /cookies status")
  assertEq(await rCookies.json(), { prev: "prior" }, "GET /cookies json")
  assertEq(
    rCookies.headers.getSetCookie(),
    ["a=1; Path=/; HttpOnly; SameSite=Lax", "b=2; Path=/cookies; SameSite=Strict"],
    "GET /cookies Set-Cookie",
  )

  const rMw = await send("/mw-header")
  assertEq(rMw.status, 200, "GET /mw-header status")
  assertEq(await rMw.text(), "mw-ok", "GET /mw-header body")
  assertEq(rMw.headers.get("x-mw"), "ok", "GET /mw-header x-mw")

  const rBlocked = await send("/guard/blocked")
  assertEq(rBlocked.status, 403, "before hook short-circuit 403")
  assertEq(await rBlocked.json(), { blocked: true }, "before hook short-circuit body")
  assertEq(rBlocked.headers.get("x-content-type-options"), "nosniff", "before hook nosniff")

  const rAllowed = await send("/guard/ok")
  assertEq(rAllowed.status, 200, "before hook pass-through 200")
  assertEq(await rAllowed.json(), { allowed: "ok" }, "before hook pass-through body")

  const rBoom = await send("/secret-boom")
  assertEq(rBoom.status, 500, "unhandled error 500")
  const boomText = await rBoom.text()
  assert(!boomText.includes("db_secret_password_999"), "unhandled error redacted internal message")
  assertEq(rBoom.headers.get("cache-control"), "no-store", "route headers preserved on 500")
  assertEq(rBoom.headers.get("x-content-type-options"), "nosniff", "500 keeps nosniff")

  const rClientErr = await send("/client-err")
  assertEq(rClientErr.status, 409, "HyperError 409")
  assert((await rClientErr.text()).includes("Already exists."), "HyperError message reaches client")

  const rValBad = await send("/validated", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "a" }),
  })
  assertEq(rValBad.status, 422, "validationErrorStatus 422")
  assertEq(rValBad.headers.get("x-val-hook"), "1", "onValidationError header")
  assertEq(
    await rValBad.json(),
    { customValidation: true, code: "validation_failed" },
    "onValidationError body",
  )

  const rValOk = await send("/validated", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "ok" }),
  })
  assertEq(rValOk.status, 200, "valid schema 200")
  assertEq(await rValOk.json(), { ok: "ok" }, "valid schema body")

  // 6. SSE streaming
  const rSse = await send("/sse")
  assertEq(rSse.status, 200, "GET /sse status")
  assert((rSse.headers.get("content-type") ?? "").includes("text/event-stream"), "SSE content-type")
  assertEq((await rSse.text()).trim(), "event: tick\ndata: 1\n\nevent: tick\ndata: 2", "SSE events")

  // 7. Drain deferred tasks and verify every expected background task ran
  if (opts.drainDeferred) {
    await opts.drainDeferred()
  }
  const expectedDeferred = [
    "raw",
    "raw",
    ...(opts.supportsStreamedBody !== false ? ["raw"] : []),
    "use-sub-raw",
    "webhook-ok",
    "mount-sub-get",
    "mount-sub-post",
  ].sort()
  assertEq([...handle.deferredEvents].sort(), expectedDeferred, "deferred events drained")
}
