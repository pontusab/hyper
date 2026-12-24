/**
 * Fast non-cryptographic hashing (`Bun.hash.xxHash3`) and constant-time secret comparison.
 *
 * Uses global `crypto.timingSafeEqual` rather than importing `node:crypto` so
 * `bun compile --trim` can still drop Node's crypto and stream modules.
 */

/** Hash a string or binary view with Bun's native xxHash3. */
export function xxh3(input: string | ArrayBufferView | ArrayBufferLike): string {
  return Bun.hash.xxHash3(input as Parameters<typeof Bun.hash.xxHash3>[0]).toString(16)
}

/** Build a strong quoted ETag for a response body. */
export function etag(body: string | ArrayBufferView | ArrayBufferLike): string {
  return `"${xxh3(body)}"`
}

/** Constant-time equality comparison for secrets and tokens. */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.byteLength !== bufB.byteLength) return false
  return crypto.timingSafeEqual(bufA, bufB)
}
