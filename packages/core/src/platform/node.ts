/**
 * Node.js platform driver (`@hyper/core/platform` under the `"node"` export condition).
 *
 * Uses `WebCookieMap`, native `node:async_hooks` `AsyncLocalStorage`,
 * `node:crypto` `timingSafeEqual`, `Buffer.byteLength`, `process.env`, and
 * non-enumerable raw body hints so `@hyper/core/node` flushes text/JSON responses
 * synchronously without `ReadableStream` overhead.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { timingSafeEqual } from "node:crypto"
import { readNodeRawBody, tagNodeRawBody } from "./raw-body.ts"
import type { AsyncStoreLike, PlatformDriver } from "./types.ts"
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

export function makeTextResponse(body: string, init: ResponseInit): Response {
  return tagNodeRawBody(new Response(body, init), body)
}

export function makeJsonResponse(
  body: unknown,
  init: ResponseInit,
  _useDefaultInit = false,
): Response {
  const serialized = JSON.stringify(body)
  if (serialized === undefined) return Response.json(body, init)
  return tagNodeRawBody(new Response(serialized, init), serialized)
}

export function cloneStaticResponse(res: Response): Response {
  const cloned = res.clone()
  const raw = readNodeRawBody(res)
  return raw !== undefined ? tagNodeRawBody(cloned, raw) : cloned
}

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text)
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
