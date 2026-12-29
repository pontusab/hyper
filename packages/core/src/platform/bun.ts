/**
 * Native Bun platform driver (`@hyper/core/platform` under the `"bun"` export condition).
 *
 * Uses JSC/Zig primitives directly (`Bun.CookieMap`, `Bun.hash.xxHash3`,
 * `Buffer.byteLength`, `crypto.timingSafeEqual`, `Bun.randomUUIDv7`, `AsyncLocalStorage`,
 * `Bun.serve` native routes & server lifecycle) with zero Web fallback code bundled.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { buildBunRoutes } from "../runtime/bun-routes.ts"
import { PAGE_RUNTIME, assertValidHtmlBundle } from "../runtime/pages.ts"
import { launchServer, stopServer } from "../runtime/server.ts"
import type {
  AsyncStoreLike,
  CookieMapLike,
  DeriveRequestOptions,
  PlatformDriver,
} from "./types.ts"

export { PAGE_RUNTIME, assertValidHtmlBundle, buildBunRoutes, launchServer, stopServer }

export function makeDerivedRequest(req: Request, opts: DeriveRequestOptions = {}): Request {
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
  _useDefaultInit = false,
): Response {
  return new Response(body, init)
}

export function makeJsonResponse(
  body: unknown,
  init: ResponseInit,
  useDefaultInit = false,
): Response {
  return useDefaultInit ? Response.json(body) : Response.json(body, init)
}

export function cloneStaticResponse(res: Response): Response {
  return res.clone()
}

export function createCookieMap(cookieHeader: string): CookieMapLike {
  return new Bun.CookieMap(cookieHeader) as unknown as CookieMapLike
}

export function xxh3(input: string | ArrayBufferView | ArrayBufferLike): string {
  return Bun.hash.xxHash3(input as Parameters<typeof Bun.hash.xxHash3>[0]).toString(16)
}

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text)
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.byteLength !== bufB.byteLength) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

export function generateRequestId(): string {
  return Bun.randomUUIDv7()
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

export const bunPlatform: PlatformDriver = {
  name: "bun",
  createCookieMap,
  xxh3,
  utf8ByteLength,
  timingSafeEqualStr,
  generateRequestId,
  readEnv,
  readAllEnv,
  createAsyncStore,
}

export const platform: PlatformDriver = bunPlatform
