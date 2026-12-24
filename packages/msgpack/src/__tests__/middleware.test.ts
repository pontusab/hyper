import { describe, expect, test } from "bun:test"
import { Hyper, HyperError, created, middlewareTag } from "@hyper/core"
import { MsgpackDecodeError, decode, encode, msgpack } from "../index.ts"

const TYPE = "application/msgpack"
const app = new Hyper()
  .use(msgpack())
  .get("/data", () => ({ at: new Date(0), skip: undefined, n: 1 }))
  .get("/nothing", () => undefined)
  .get("/created", () => created({ id: 1 }))
  .get(
    "/stream",
    () =>
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("chunk"))
          c.close()
        },
      }) as never,
  )
  .get("/image", () => new Response("png", { headers: { "content-type": "image/png" } }))
  .get("/fail", () => {
    throw new HyperError({ status: 418, message: "teapot" })
  })
  .post("/echo", ({ body }) => ({ body: body as never }))
const send = (path: string, init: RequestInit = {}) =>
  app.fetch(
    new Request(`http://local${path}`, { ...init, headers: { accept: TYPE, ...init.headers } }),
  )
const decoded = async (r: Response) => decode(await r.bytes())

describe("msgpack()", () => {
  test("sends the same data JSON would", async () => {
    const packed = await send("/data")
    expect(packed.headers.get("content-type")).toBe(TYPE)
    expect(packed.headers.get("vary")).toBe("Accept")
    const plain = await send("/data", { headers: { accept: "application/json" } })
    expect(await decoded(packed)).toEqual((await plain.json()) as never)
  })

  test("keeps the status of response helpers", async () => {
    const res = await send("/created")
    expect(res.status).toBe(201)
    expect(await decoded(res)).toEqual({ id: 1 })
  })

  test("streams, files, and empty results are left alone", async () => {
    expect(await (await send("/stream")).text()).toBe("chunk")
    expect((await send("/nothing")).status).toBe(204)
    const image = await send("/image")
    expect(image.headers.get("content-type")).toBe("image/png")
    expect(await image.text()).toBe("png")
  })

  test("errors stay JSON", async () => {
    const res = await send("/fail")
    expect(res.status).toBe(418)
    expect(res.headers.get("content-type")).toContain("json")
  })

  test("decodes bodies, and refuses broken ones with a 400", async () => {
    const post = (body: Uint8Array) =>
      send("/echo", { method: "POST", body: body as never, headers: { "content-type": TYPE } })
    expect(await decoded(await post(encode({ a: [1, 2] })))).toEqual({ body: { a: [1, 2] } })
    const bad = await post(new Uint8Array([0x92, 1]))
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ error: { code: "invalid_msgpack" } })
  })

  test("skips pre-encoded / 304 responses, strips etag on re-encode, omits body for HEAD, and tags middleware", async () => {
    const special = new Hyper()
      .use(msgpack())
      .get(
        "/gzipped",
        () =>
          new Response('{"a":1}', {
            headers: { "content-type": "application/json", "content-encoding": "gzip" },
          }),
      )
      .get(
        "/not-modified",
        () => new Response(null, { status: 304, headers: { "content-type": "application/json" } }),
      )
      .get("/with-etag", () => Response.json({ ok: true }, { headers: { etag: '"json-etag"' } }))
      .head("/head-data", () => ({ ok: true }))
      .head("/head-json", () => Response.json({ ok: true }))

    const gz = await special.fetch(
      new Request("http://local/gzipped", { headers: { accept: TYPE } }),
    )
    expect(gz.headers.get("content-encoding")).toBe("gzip")
    expect(gz.headers.get("content-type")).toBe("application/json")

    const nm = await special.fetch(
      new Request("http://local/not-modified", { headers: { accept: TYPE } }),
    )
    expect(nm.status).toBe(304)

    const et = await special.fetch(
      new Request("http://local/with-etag", { headers: { accept: TYPE } }),
    )
    expect(et.headers.get("content-type")).toBe(TYPE)
    expect(et.headers.get("etag")).toBeNull()
    expect(await decoded(et)).toEqual({ ok: true })

    const hd1 = await special.fetch(
      new Request("http://local/head-data", { method: "HEAD", headers: { accept: TYPE } }),
    )
    expect(hd1.headers.get("content-type")).toBe(TYPE)
    expect(await hd1.text()).toBe("")

    const hd2 = await special.fetch(
      new Request("http://local/head-json", { method: "HEAD", headers: { accept: TYPE } }),
    )
    expect(hd2.headers.get("content-type")).toBe(TYPE)
    expect(await hd2.text()).toBe("")

    expect(middlewareTag(msgpack())).toBe("@hyper/msgpack")
  })
})

describe("numbers from other encoders", () => {
  const big = (tag: number, v: bigint) => {
    const out = new Uint8Array(9)
    const dv = new DataView(out.buffer)
    out[0] = tag
    if (tag === 0xcf) dv.setBigUint64(1, v)
    else dv.setBigInt64(1, v)
    return out
  }
  test("64-bit integers and 32-bit floats", () => {
    expect(decode(big(0xcf, 1_766_400_000_000n))).toBe(1_766_400_000_000)
    expect(decode(big(0xd3, -1_766_400_000_000n))).toBe(-1_766_400_000_000)
    expect(decode(new Uint8Array([0xca, 0x3f, 0xc0, 0, 0]))).toBe(1.5)
  })
  test("an integer that would be rounded is refused", () => {
    expect(() => decode(big(0xcf, 2n ** 53n + 1n))).toThrow(MsgpackDecodeError)
    expect(() => decode(big(0xd3, -(2n ** 60n)))).toThrow(/too big/)
    expect(() => decode(new Uint8Array([0xcf, 0, 0]))).toThrow(/truncated/)
  })
})

describe("round trips", () => {
  test("every size boundary of integers, strings, and binary", () => {
    for (const p of [5, 7, 8, 15, 16, 31, 32, 40, 53]) {
      for (const n of [2 ** p - 1, 2 ** p, -(2 ** p), -(2 ** p) - 1].filter(Number.isSafeInteger)) {
        expect(decode(encode(n)), String(n)).toBe(n)
      }
    }
    for (const n of [0, 31, 32, 255, 256, 65_535, 65_536]) {
      expect(decode(encode("x".repeat(n)))).toBe("x".repeat(n))
      expect((decode(encode(new Uint8Array(n))) as Uint8Array).length).toBe(n)
    }
    for (const n of [0, 15, 16, 65_535, 65_536]) {
      expect((decode(encode(new Array(n).fill(0))) as unknown[]).length).toBe(n)
    }
    for (const v of [1.5, -0.1, Number.MAX_VALUE, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(decode(encode(v))).toBe(v)
    }
    expect(decode(encode("é🎉".repeat(20)))).toBe("é🎉".repeat(20))
  })

  test("random bytes never crash or hang the decoder", () => {
    let seed = 42
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) & 0xff
    for (let i = 0; i < 5000; i++) {
      const bytes = Uint8Array.from({ length: 1 + (next() % 40) }, next)
      try {
        decode(bytes)
      } catch (e) {
        expect(e).toBeInstanceOf(MsgpackDecodeError)
      }
    }
  })
})
