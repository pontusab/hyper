/**
 * Node.js platform driver (`@hyper/core/platform` under the `"node"` export condition).
 *
 * Uses `WebCookieMap`, `node:async_hooks` `AsyncLocalStorage`, `node:crypto`
 * `timingSafeEqual`, `process.env`, and `NodeFastResponse` so `@hyper/core/node`
 * flushes text/JSON responses synchronously without `ReadableStream` overhead.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { timingSafeEqual } from "node:crypto"
import { REQUEST_SOCKET } from "../http/client-ip.ts"
import {
  NodeFastResponse,
  copyNodeResponseTags,
  createNodeJsonResponse,
  createNodeTextResponse,
} from "./node-response.ts"
import type { AsyncStoreLike, DeriveRequestOptions, PlatformDriver } from "./types.ts"
import {
  PAGE_RUNTIME,
  assertValidHtmlBundle,
  buildBunRoutes,
  createCookieMap,
  generateRequestId,
  launchServer,
  stopServer,
  xxh3,
} from "./web.ts"

export {
  PAGE_RUNTIME,
  assertValidHtmlBundle,
  buildBunRoutes,
  createCookieMap,
  generateRequestId,
  launchServer,
  stopServer,
  xxh3,
}

export function makeDerivedRequest(req: Request, opts: DeriveRequestOptions = {}): Request {
  // The Node adapter's lazy `NodeIncomingRequest` passes `instanceof Request`
  // but lacks Undici's internal `#state`, so passing it directly to `new Request(...)` throws.
  if (REQUEST_SOCKET in req) {
    const init: RequestInit & { duplex?: "half" } = {
      method: req.method,
      headers: opts.headers ?? req.headers,
      signal: req.signal,
    }
    const body = opts.body !== undefined ? opts.body : req.body
    if (body !== null) {
      init.body = body
      init.duplex = "half"
    }
    return new Request(opts.url ?? req.url, init)
  }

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

export function makeTextResponse(
  body: string,
  init: ResponseInit,
  useDefaultInit = false,
): Response {
  return createNodeTextResponse(body, init, useDefaultInit)
}

export function makeJsonResponse(
  body: unknown,
  init: ResponseInit,
  useDefaultInit = false,
): Response {
  const serialized = JSON.stringify(body)
  if (serialized === undefined) return Response.json(body, useDefaultInit ? undefined : init)
  return createNodeJsonResponse(serialized, init, useDefaultInit)
}

export function cloneStaticResponse(res: Response): Response {
  if (res instanceof NodeFastResponse) return res.clone()
  return copyNodeResponseTags(res, res.clone())
}

/** Exact UTF-8 byte length with an inline ASCII fast path avoiding native `Buffer.byteLength` crossings. */
export function utf8ByteLength(text: string): number {
  const len = text.length
  for (let i = 0; i < len; i++) {
    if (text.charCodeAt(i) > 0x7f) return Buffer.byteLength(text)
  }
  return len
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.byteLength !== bufB.byteLength) return false
  return timingSafeEqual(bufA, bufB)
}

export function readEnv(key: string): string | undefined {
  return process.env[key]
}

export function readAllEnv(): Record<string, string | undefined> {
  return process.env
}

export function createAsyncStore<T>(): AsyncStoreLike<T> | null {
  return new AsyncLocalStorage<T>()
}

export const nodePlatform: PlatformDriver = {
  name: "node",
  createCookieMap,
  xxh3,
  utf8ByteLength,
  timingSafeEqualStr,
  generateRequestId,
  readEnv,
  readAllEnv,
  createAsyncStore,
}

export const platform: PlatformDriver = nodePlatform
