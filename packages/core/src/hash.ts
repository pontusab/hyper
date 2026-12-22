/**
 * Hashing helpers — always `Bun.hash.xxHash3` for cache keys, ETags,
 * idempotency keys. Never `crypto.createHash('md5')` or similar.
 *
 * Constant-time compare uses the native `crypto.timingSafeEqual` global.
 * Importing it from `node:crypto` runs the same code but stops `--trim`
 * from dropping Node's crypto and stream modules.
 */

/**
 * Hash a string or binary view with Bun's native xxHash3.
 * Passes strings directly without TextEncoder/Uint8Array copies.
 */
export function xxh3(input: string | ArrayBufferView | ArrayBufferLike): string {
  return Bun.hash.xxHash3(input as Parameters<typeof Bun.hash.xxHash3>[0]).toString(16)
}

/** Build an ETag for a response body. Strong by default. */
export function etag(body: string | ArrayBufferView | ArrayBufferLike): string {
  return `"${xxh3(body)}"`
}

/**
 * Constant-time string equality. Inputs must be the same length;
 * otherwise returns false without any comparison (short-circuit is
 * safe — leaking length is not a secret-material leak).
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))
}
