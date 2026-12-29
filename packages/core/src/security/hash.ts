/**
 * Fast non-cryptographic hashing (`xxh3` / `etag`) and constant-time secret comparison.
 *
 * Delegates to `platform/` (`Bun.hash.xxHash3` + `crypto.timingSafeEqual` on Bun;
 * pure Web Standards 64-bit hash + constant-time UTF-8 comparison on Cloudflare
 * Workers, Deno, and Node) without importing `node:crypto`.
 */

import {
  timingSafeEqualStr as platformTimingSafeEqualStr,
  xxh3 as platformXxh3,
} from "@hyper/core/platform"

/** Hash a string or binary view with the active platform's fast 64-bit hash. */
export function xxh3(input: string | ArrayBufferView | ArrayBufferLike): string {
  return platformXxh3(input)
}

/** Build a strong quoted ETag for a response body. */
export function etag(body: string | ArrayBufferView | ArrayBufferLike): string {
  return `"${platformXxh3(body)}"`
}

/** Constant-time equality comparison for secrets and tokens. */
export function timingSafeEqualStr(a: string, b: string): boolean {
  return platformTimingSafeEqualStr(a, b)
}
