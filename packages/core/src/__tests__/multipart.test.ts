import { describe, expect, test } from "bun:test"
import {
  DEFAULT_MAX_FORM_FIELDS,
  type StandardSchemaV1,
  formDataToObject,
  hyper,
  invoke,
  parseBodyAuto,
  route,
} from "../index.ts"

/** Minimal Standard Schema helper to test validation without pulling external libs. */
function schema<T>(
  validate: (raw: unknown) => T | { issues: Array<{ message: string }> },
): StandardSchemaV1<T, T> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate(raw: unknown) {
        const res = validate(raw)
        if (res && typeof res === "object" && "issues" in res && Array.isArray(res.issues)) {
          return { issues: res.issues }
        }
        return { value: res as T }
      },
    },
  }
}

const uploadSchema = schema<{ avatar: File; title: string }>((raw) => {
  if (!raw || typeof raw !== "object" || raw instanceof FormData) {
    return { issues: [{ message: "expected plain object" }] }
  }
  const rec = raw as Record<string, unknown>
  if (!(rec.avatar instanceof File) || typeof rec.title !== "string" || rec.title.length === 0) {
    return { issues: [{ message: "avatar (File) and non-empty title (string) required" }] }
  }
  return { avatar: rec.avatar, title: rec.title }
})

const multiUploadSchema = schema<{ photos: File[]; tags: string[] }>((raw) => {
  if (!raw || typeof raw !== "object") return { issues: [{ message: "expected object" }] }
  const rec = raw as Record<string, unknown>
  const photos = Array.isArray(rec.photos)
    ? rec.photos
    : rec.photos instanceof File
      ? [rec.photos]
      : null
  const tags = Array.isArray(rec.tags) ? rec.tags : typeof rec.tags === "string" ? [rec.tags] : null
  if (
    !photos ||
    !photos.every((p): p is File => p instanceof File) ||
    !tags ||
    !tags.every((t): t is string => typeof t === "string")
  ) {
    return { issues: [{ message: "invalid photos or tags" }] }
  }
  return { photos, tags }
})

describe("multipart/form-data schema coercion & urlencoded hardening", () => {
  test("coerces multipart/form-data into a plain object for Standard Schema validation", async () => {
    const app = hyper().post("/upload", { body: uploadSchema }, async ({ body }) => ({
      title: body.title,
      filename: body.avatar.name,
      size: body.avatar.size,
      text: await body.avatar.text(),
    }))

    const form = new FormData()
    form.set("title", "profile")
    form.set("avatar", new File(["hello-bytes"], "pic.txt", { type: "text/plain" }))

    const res = await invoke(app, { method: "POST", path: "/upload", body: form })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({
      title: "profile",
      filename: "pic.txt",
      size: 11,
      text: "hello-bytes",
    })
  })

  test("returns 400 validation_failed when coerced multipart fields fail body schema validation", async () => {
    const app = hyper().post("/upload", { body: uploadSchema }, ({ body }) => ({
      title: body.title,
    }))

    const form = new FormData()
    form.set("title", "")
    form.set("avatar", "not-a-file")

    const res = await invoke(app, { method: "POST", path: "/upload", body: form })
    expect(res.status).toBe(400)
    expect((res.data as { error: { code: string } }).error.code).toBe("validation_failed")
  })

  test("collects repeated multipart File and text fields into arrays in submission order", async () => {
    const app = hyper().post("/gallery", { body: multiUploadSchema }, async ({ body }) => ({
      names: body.photos.map((f) => f.name),
      contents: await Promise.all(body.photos.map((f) => f.text())),
      tags: body.tags,
    }))

    const form = new FormData()
    form.append("photos", new File(["one"], "1.txt"))
    form.append("photos", new File(["two"], "2.txt"))
    form.append("tags", "summer")
    form.append("tags", "beach")

    const res = await invoke(app, { method: "POST", path: "/gallery", body: form })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({
      names: ["1.txt", "2.txt"],
      contents: ["one", "two"],
      tags: ["summer", "beach"],
    })
  })

  test("keeps raw FormData on untyped routes without a body schema", async () => {
    const app = hyper().post("/raw-upload", ({ body }) => ({
      isFormData: body instanceof FormData,
      name: body instanceof FormData ? body.get("name") : null,
    }))

    const form = new FormData()
    form.set("name", "untyped")

    const res = await invoke(app, { method: "POST", path: "/raw-upload", body: form })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({ isFormData: true, name: "untyped" })
  })

  test("rejects __proto__, constructor, and prototype keys in schema-validated multipart with 400", async () => {
    const anyObject = schema<Record<string, unknown>>((raw) => raw as Record<string, unknown>)
    const app = hyper().post("/upload", { body: anyObject }, ({ body }) => ({
      keys: Object.keys(body),
    }))

    for (const forbidden of ["__proto__", "constructor", "prototype"]) {
      const form = new FormData()
      form.set("ok", "1")
      form.set(forbidden, "polluted")

      const res = await invoke(app, { method: "POST", path: "/upload", body: form })
      expect(res.status).toBe(400)
      expect((res.data as { error: { code: string } }).error.code).toBe(
        "prototype_pollution_rejected",
      )
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    }
  })

  test("skips forbidden keys without mutating Object.prototype when rejectProtoKeys is false", async () => {
    const anyObject = schema<Record<string, unknown>>((raw) => raw as Record<string, unknown>)
    const app = hyper({ security: { rejectProtoKeys: false } }).post(
      "/upload",
      { body: anyObject },
      ({ body }) => ({
        keys: Object.keys(body),
        ok: body.ok,
      }),
    )

    const form = new FormData()
    form.set("ok", "yes")
    form.set("__proto__", "ignored")

    const res = await invoke(app, { method: "POST", path: "/upload", body: form })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({ keys: ["ok"], ok: "yes" })
  })

  test("safely handles inherited Object.prototype property names like toString and valueOf", async () => {
    const anyObject = schema<Record<string, unknown>>((raw) => raw as Record<string, unknown>)
    const app = hyper().post("/props", { body: anyObject }, ({ body }) => ({
      hasOwnToString: Object.hasOwn(body, "toString"),
      toStringVal: body.toString,
      valueOfVal: body.valueOf,
    }))

    const form = new FormData()
    form.append("toString", "first")
    form.append("toString", "second")
    form.set("valueOf", "single")

    const res = await invoke(app, { method: "POST", path: "/props", body: form })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({
      hasOwnToString: true,
      toStringVal: ["first", "second"],
      valueOfVal: "single",
    })
  })

  test("enforces bodyLimitBytes with 413 on multipart uploads before parsing", async () => {
    const app = hyper().use(
      route
        .post("/small")
        .body(uploadSchema)
        .bodyLimit(128)
        .handle(({ body }) => ({ title: body.title })),
    )

    const form = new FormData()
    form.set("title", "too-big")
    form.set("avatar", new File(["x".repeat(512)], "big.bin"))

    const res = await invoke(app, { method: "POST", path: "/small", body: form })
    expect(res.status).toBe(413)
    expect((res.data as { error: { code: string } }).error.code).toBe("body_too_large")
  })

  test("rejects multipart field-count floods exceeding DEFAULT_MAX_FORM_FIELDS with 400", async () => {
    const anyObject = schema<Record<string, unknown>>((raw) => raw as Record<string, unknown>)
    const app = hyper().post("/flood", { body: anyObject }, ({ body }) => ({
      count: Object.keys(body).length,
    }))

    const form = new FormData()
    for (let i = 0; i <= DEFAULT_MAX_FORM_FIELDS; i++) {
      form.append("a", "1")
    }

    const res = await invoke(app, { method: "POST", path: "/flood", body: form })
    expect(res.status).toBe(400)
    expect((res.data as { error: { code: string } }).error.code).toBe("too_many_form_fields")
  })

  test("returns 400 invalid_form_data for malformed multipart boundary", async () => {
    const app = hyper().post("/upload", { body: uploadSchema }, ({ body }) => ({
      title: body.title,
    }))

    const built = app.build()
    const res = await built.fetch(
      new Request("http://localhost/upload", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=missing" },
        body: "not-valid-multipart-content",
      }),
    )
    expect(res.status).toBe(400)
    const json = (await res.json()) as { error: { code: string } }
    expect(json.error.code).toBe("invalid_form_data")
  })

  test("does not misparse suffixed content types like multipart/form-data-evil", async () => {
    const app = hyper().post("/echo", ({ body }) => ({
      isArrayBuffer: body instanceof ArrayBuffer,
    }))

    const built = app.build()
    const res = await built.fetch(
      new Request("http://localhost/echo", {
        method: "POST",
        headers: { "content-type": "multipart/form-data-evil" },
        body: "payload",
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ isArrayBuffer: true })
  })

  test("collects repeated keys, rejects proto keys, and caps fields on x-www-form-urlencoded", async () => {
    const app = hyper().post("/form", ({ body }) => body)
    const built = app.build()

    // Repeated keys + single key + inherited prototype key name
    const okRes = await built.fetch(
      new Request("http://localhost/form", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
        body: "tag=a&tag=b&single=1&toString=safe",
      }),
    )
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({
      tag: ["a", "b"],
      single: "1",
      toString: "safe",
    })

    // Forbidden key rejected with 400
    for (const bad of ["__proto__=1", "constructor=1", "prototype=1"]) {
      const badRes = await built.fetch(
        new Request("http://localhost/form", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: `ok=1&${bad}`,
        }),
      )
      expect(badRes.status).toBe(400)
      const json = (await badRes.json()) as { error: { code: string } }
      expect(json.error.code).toBe("prototype_pollution_rejected")
    }

    // Field-count flood rejected with 400
    const floodBody = Array.from({ length: DEFAULT_MAX_FORM_FIELDS + 1 }, () => "a=1").join("&")
    const floodRes = await built.fetch(
      new Request("http://localhost/form", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: floodBody,
      }),
    )
    expect(floodRes.status).toBe(400)
    const floodJson = (await floodRes.json()) as { error: { code: string } }
    expect(floodJson.error.code).toBe("too_many_form_fields")
  })

  test("formDataToObject and parseBodyAuto fail closed on invalid or zero maxFields", async () => {
    const fd = new FormData()
    fd.append("a", "1")
    fd.append("a", "2")
    fd.append("b", "3")
    expect(formDataToObject(fd)).toEqual({ a: ["1", "2"], b: "3" })
    expect(() => formDataToObject(fd, { maxFields: 2 })).toThrow(/exceeds the 2-field limit/)
    expect(() => formDataToObject(fd, { maxFields: 0 })).toThrow(/exceeds the 0-field limit/)
    expect(formDataToObject(new FormData(), { maxFields: 0 })).toEqual({})

    for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(() => formDataToObject(fd, { maxFields: invalid })).toThrow(RangeError)
      const urlReq = new Request("http://localhost/form", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "a=1",
      })
      await expect(parseBodyAuto(urlReq, { maxFormFields: invalid })).rejects.toThrow(RangeError)
    }

    const protoFd = new FormData()
    protoFd.set("ok", "1")
    protoFd.set("__proto__", new File(["evil"], "evil.txt"))
    expect(() => formDataToObject(protoFd)).toThrow(/Forbidden key "__proto__"/)
    expect(formDataToObject(protoFd, { rejectProtoKeys: false })).toEqual({ ok: "1" })
  })

  test("enforces maxFormFields on untyped multipart routes and direct parseBodyAuto calls", async () => {
    const app = hyper().post("/raw", ({ body }) => ({ isForm: body instanceof FormData }))
    const flood = new FormData()
    for (let i = 0; i <= DEFAULT_MAX_FORM_FIELDS; i++) flood.append("a", "1")

    const res = await invoke(app, { method: "POST", path: "/raw", body: flood })
    expect(res.status).toBe(400)
    expect((res.data as { error: { code: string } }).error.code).toBe("too_many_form_fields")

    const smallForm = new FormData()
    smallForm.append("a", "1")
    smallForm.append("b", "2")
    smallForm.append("c", "3")
    const rawReq = new Request("http://localhost/raw", { method: "POST", body: smallForm })
    await expect(parseBodyAuto(rawReq, { maxFormFields: 2 })).rejects.toThrow(
      /exceeds the 2-field limit/,
    )
  })

  test("enforces bodyLimit on urlencoded and chunked multipart streams, and preserves mixed-case boundaries", async () => {
    const anyObject = schema<Record<string, unknown>>((raw) => raw as Record<string, unknown>)
    const app = hyper({ security: { rejectProtoKeys: false } })
      .use(
        route
          .post("/small-url")
          .bodyLimit(16)
          .handle(({ body }) => body),
      )
      .use(
        route
          .post("/small-stream")
          .body(anyObject)
          .bodyLimit(64)
          .handle(({ body }) => body),
      )
      .post("/mixed-ct", { body: anyObject }, ({ body }) => body)

    const built = app.build()

    // rejectProtoKeys: false skips forbidden key on urlencoded without polluting
    const noProtoRes = await built.fetch(
      new Request("http://localhost/small-url", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "a=1&__proto__=x",
      }),
    )
    expect(noProtoRes.status).toBe(200)
    expect(await noProtoRes.json()).toEqual({ a: "1" })

    // 413 on oversized urlencoded body
    const bigUrlRes = await built.fetch(
      new Request("http://localhost/small-url", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `k=${"x".repeat(64)}`,
      }),
    )
    expect(bigUrlRes.status).toBe(413)

    // 413 on chunked (no Content-Length) multipart stream
    const boundary = "ChunkBound123"
    const chunkPayload = new TextEncoder().encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="data"\r\n\r\n${"z".repeat(200)}\r\n--${boundary}--\r\n`,
    )
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunkPayload)
        controller.close()
      },
    })
    const streamRes = await built.fetch(
      new Request("http://localhost/small-stream", {
        method: "POST",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
        body: stream,
      }),
    )
    expect(streamRes.status).toBe(413)

    // Mixed-case Content-Type with whitespace and case-sensitive boundary
    const mixedBoundary = "AbCdEf123"
    const mixedBody = `--${mixedBoundary}\r\nContent-Disposition: form-data; name="field"\r\n\r\nok\r\n--${mixedBoundary}--\r\n`
    const mixedRes = await built.fetch(
      new Request("http://localhost/mixed-ct", {
        method: "POST",
        headers: { "content-type": `  MULTIPART/FORM-DATA ; boundary=${mixedBoundary}  ` },
        body: mixedBody,
      }),
    )
    expect(mixedRes.status).toBe(200)
    expect(await mixedRes.json()).toEqual({ field: "ok" })
  })

  test("maintains full app.fetch() and Bun.serve .listen() parity for multipart & urlencoded", async () => {
    const app = hyper()
      .post("/upload", { body: uploadSchema }, async ({ body }) => ({
        title: body.title,
        file: await body.avatar.text(),
      }))
      .post("/form", ({ body }) => body)

    const built = app.build()
    const live = app.listen({ port: 0, hostname: "127.0.0.1", banner: false })
    const base = `http://127.0.0.1:${live.server!.port}`
    try {
      const makeForm = () => {
        const f = new FormData()
        f.set("title", "parity")
        f.set("avatar", new File(["hello"], "a.txt"))
        return f
      }

      const fetchUpload = await built.fetch(
        new Request("http://localhost/upload", { method: "POST", body: makeForm() }),
      )
      const listenUpload = await fetch(`${base}/upload`, {
        method: "POST",
        body: makeForm(),
      })
      expect(listenUpload.status).toBe(fetchUpload.status)
      expect(await listenUpload.json()).toEqual(await fetchUpload.json())

      const protoForm = () => {
        const f = new FormData()
        f.set("title", "bad")
        f.set("avatar", new File(["x"], "a.txt"))
        f.set("__proto__", "evil")
        return f
      }
      const fetchProto = await built.fetch(
        new Request("http://localhost/upload", { method: "POST", body: protoForm() }),
      )
      const listenProto = await fetch(`${base}/upload`, {
        method: "POST",
        body: protoForm(),
      })
      expect(listenProto.status).toBe(400)
      expect(listenProto.status).toBe(fetchProto.status)

      const fetchUrl = await built.fetch(
        new Request("http://localhost/form", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "k=1&k=2&single=x",
        }),
      )
      const listenUrl = await fetch(`${base}/form`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "k=1&k=2&single=x",
      })
      expect(listenUrl.status).toBe(fetchUrl.status)
      expect(await listenUrl.json()).toEqual(await fetchUrl.json())
    } finally {
      await live.close(true)
    }
  })
})
