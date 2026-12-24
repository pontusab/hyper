/** Fast non-cryptographic hashing and constant-time secret comparison, done by the host. */

import { type HashInput, host } from "../runtime/host.ts"

/** Hash a string or binary view: xxHash3 on Bun. */
export function xxh3(input: HashInput): string {
  return host.hash(input)
}

/** Build a strong quoted ETag for a response body. */
export function etag(body: HashInput): string {
  return `"${xxh3(body)}"`
}

/** Constant-time equality comparison for secrets and tokens. */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.byteLength !== bufB.byteLength) return false
  return host.timingSafeEqual(bufA, bufB)
}
