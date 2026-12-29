/**
 * Web Standards `Request` derivation helper shared across platform drivers.
 */

import type { DeriveRequestOptions } from "./types.ts"

/**
 * Derive a `Request` with an overridden URL, headers, and/or streaming body using
 * standard Web `Request` semantics (`duplex: "half"` whenever a body is supplied).
 */
export function deriveWebRequest(req: Request, opts: DeriveRequestOptions = {}): Request {
  if (opts.url !== undefined) {
    if (opts.headers === undefined && opts.body === undefined) {
      return new Request(opts.url, req)
    }
    const init: RequestInit & { duplex?: "half" } = {
      method: req.method,
      headers: opts.headers ?? req.headers,
      signal: req.signal,
      redirect: req.redirect,
    }
    const body = opts.body !== undefined ? opts.body : req.body
    if (body !== null) {
      init.body = body
      init.duplex = "half"
    }
    return new Request(opts.url, init)
  }
  const init: RequestInit & { duplex?: "half" } = {}
  if (opts.headers !== undefined) init.headers = opts.headers
  if (opts.body !== undefined) {
    init.body = opts.body
    if (opts.body !== null) init.duplex = "half"
  }
  return new Request(req, init)
}
