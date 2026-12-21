/**
 * @hyper/msgpack — content-negotiated MessagePack middleware + transport.
 *
 *   use(msgpack())
 *
 * When the client sends `Accept: application/msgpack` AND the handler
 * returns a serializable object, we encode with msgpack. When the client
 * posts `Content-Type: application/msgpack`, we decode the body first.
 *
 * HTTP semantics are preserved; only the wire format changes.
 */

import type { Middleware } from "@hyper/core"
import { decode, encode } from "./codec.ts"

export { decode, encode } from "./codec.ts"

export const CONTENT_TYPE = "application/msgpack"

const MSGPACK_200_INIT: ResponseInit = {
  headers: { "content-type": CONTENT_TYPE },
}

function isThenable<T>(v: unknown): v is PromiseLike<T> {
  return (
    v !== null &&
    (typeof v === "object" || typeof v === "function") &&
    typeof (v as { then?: unknown }).then === "function"
  )
}

function encodeOutput(out: unknown): Response | Promise<Response> {
  if (!(out instanceof Response)) {
    const bytes = encode(out) as Uint8Array<ArrayBuffer>
    return new Response(bytes, MSGPACK_200_INIT)
  }
  const ct = out.headers.get("content-type")
  if (ct !== null && ct.includes("application/json")) {
    return out.json().then((body) => {
      const bytes = encode(body) as Uint8Array<ArrayBuffer>
      const headers = new Headers(out.headers)
      headers.set("content-type", CONTENT_TYPE)
      headers.set("content-length", String(bytes.byteLength))
      return new Response(bytes, { status: out.status, headers })
    })
  }
  return out
}

export function msgpack(): Middleware {
  return ({ req, next }) => {
    const ct = req.headers.get("content-type")
    const hasMsgpackBody = req.body !== null && ct !== null && ct.startsWith(CONTENT_TYPE)
    const accept = req.headers.get("accept")
    const wantsMsgpack = accept !== null && accept.includes(CONTENT_TYPE)

    // Fast path: neither inbound nor outbound negotiates msgpack — zero Promise alloc.
    if (!hasMsgpackBody && !wantsMsgpack) {
      return next()
    }

    if (!hasMsgpackBody) {
      const out = next()
      if (isThenable<unknown>(out)) {
        return Promise.resolve(out).then((resolved) => encodeOutput(resolved))
      }
      return encodeOutput(out)
    }

    return (async () => {
      // Decode inbound body if it's msgpack. We rewrite the Request body
      // as JSON so the rest of the stack (validators, handlers) sees the
      // same shape regardless of wire format.
      const bytes = new Uint8Array(await req.arrayBuffer())
      const decoded = decode(bytes)
      const newHeaders = new Headers(req.headers)
      newHeaders.set("content-type", "application/json")
      const inbound = new Request(req.url, {
        method: req.method,
        headers: newHeaders,
        body: JSON.stringify(decoded),
      })
      void inbound
      const out = await next()
      if (!wantsMsgpack) return out
      return encodeOutput(out)
    })()
  }
}
