/**
 * @hyper/msgpack — content-negotiated MessagePack middleware + transport.
 *
 *   use(msgpack())
 *
 * When the client sends `Accept: application/msgpack` AND the handler
 * returns a serializable object, we encode with msgpack. When the client
 * posts `Content-Type: application/msgpack`, the handler gets the decoded body.
 *
 * A route's `body` schema runs before middleware, so it sees the raw bytes. Validate
 * MessagePack input in the handler instead.
 *
 * HTTP semantics are preserved; only the wire format changes.
 */

import {
  type HandlerReturn,
  HyperError,
  type Middleware,
  coerce,
  isThenable,
  tagMiddleware,
} from "@hyper/core"
import { MsgpackDecodeError, decode, encode } from "./codec.ts"

export { MsgpackDecodeError, decode, encode } from "./codec.ts"

export const CONTENT_TYPE = "application/msgpack"

const MSGPACK_200_INIT: ResponseInit = {
  headers: { "content-type": CONTENT_TYPE, vary: "Accept" },
}

/** Streams, files, and empty results are left to core, which knows how to send them. */
function isData(out: unknown): boolean {
  if (out === null || out === undefined) return false
  if (typeof out !== "object" || Array.isArray(out)) return true
  const o = out as { stream?: unknown; [Symbol.asyncIterator]?: unknown }
  return (
    Object.getPrototypeOf(out) === Object.prototype &&
    o.stream === undefined &&
    o[Symbol.asyncIterator] === undefined
  )
}

function encodeOutput(out: unknown, isHead: boolean): Response | Promise<Response> {
  if (!(out instanceof Response)) {
    if (!isData(out)) return encodeOutput(coerce(out as HandlerReturn), isHead)
    const bytes = encode(out) as Uint8Array<ArrayBuffer>
    if (isHead) {
      return new Response(null, {
        headers: {
          "content-type": CONTENT_TYPE,
          vary: "Accept",
          "content-length": String(bytes.byteLength),
        },
      })
    }
    return new Response(bytes, MSGPACK_200_INIT)
  }
  if (
    out.body === null ||
    out.status === 204 ||
    out.status === 304 ||
    out.headers.has("content-encoding")
  ) {
    return out
  }
  const ct = out.headers.get("content-type")
  if (ct !== null && ct.includes("application/json")) {
    return out.json().then((body) => {
      const bytes = encode(body) as Uint8Array<ArrayBuffer>
      const headers = new Headers(out.headers)
      headers.set("content-type", CONTENT_TYPE)
      headers.append("vary", "Accept")
      headers.set("content-length", String(bytes.byteLength))
      headers.delete("etag")
      return new Response(isHead ? null : bytes, { status: out.status, headers })
    })
  }
  return out
}

export function msgpack(): Middleware {
  const mw: Middleware = ({ req, input, next }) => {
    const ct = req.headers.get("content-type")
    const hasMsgpackBody = req.body !== null && ct !== null && ct.startsWith(CONTENT_TYPE)
    const accept = req.headers.get("accept")
    const wantsMsgpack = accept !== null && accept.includes(CONTENT_TYPE)

    // Fast path: neither inbound nor outbound negotiates msgpack — zero Promise alloc.
    if (!hasMsgpackBody && !wantsMsgpack) {
      return next()
    }

    const isHead = req.method === "HEAD"

    if (!hasMsgpackBody) {
      const out = next()
      if (isThenable<unknown>(out)) {
        return Promise.resolve(out).then((resolved) => encodeOutput(resolved, isHead))
      }
      return encodeOutput(out, isHead)
    }

    // Core has already read the body, as raw bytes because it doesn't know this type.
    const target = input as { body?: unknown }
    if (target.body instanceof ArrayBuffer) {
      try {
        target.body = decode(new Uint8Array(target.body))
      } catch (e) {
        if (!(e instanceof MsgpackDecodeError)) throw e
        throw new HyperError({ status: 400, code: "invalid_msgpack", message: e.message })
      }
    }
    const out = next()
    if (!wantsMsgpack) return out
    return isThenable<unknown>(out)
      ? Promise.resolve(out).then((resolved) => encodeOutput(resolved, isHead))
      : encodeOutput(out, isHead)
  }

  return tagMiddleware(mw, "@hyper/msgpack")
}
