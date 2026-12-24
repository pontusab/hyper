/**
 * The functions Hyper needs from the runtime it runs on.
 *
 * Bun is the default. An adapter for another host, such as `workers()`, passes its own to `setHost()`.
 */

import type { CookieMap } from "bun"

export type HashInput = string | ArrayBufferView | ArrayBufferLike

export interface Host {
  /** Parses a `Cookie` header into a map that records changes for `Set-Cookie`. */
  readonly cookieMap: (header: string) => CookieMap
  /** Fast hash for ETags and cache keys, never for secrets. */
  readonly hash: (input: HashInput) => string
  /** Compares two values of equal length in constant time. */
  readonly timingSafeEqual: (a: Uint8Array, b: Uint8Array) => boolean
}

export let host: Host = {
  cookieMap: (header) => new Bun.CookieMap(header),
  hash: (input) => Bun.hash.xxHash3(input as Parameters<typeof Bun.hash.xxHash3>[0]).toString(16),
  // The global rather than `node:crypto`, so `bun compile --trim` can drop Node's crypto and streams.
  timingSafeEqual: (a, b) => crypto.timingSafeEqual(a, b),
}

/** Use another host's functions for the whole process. */
export function setHost(next: Host): void {
  host = next
}
