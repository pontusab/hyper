/**
 * Installs the few Bun globals Hyper calls at request time on Neon's Node 24 runtime.
 */

import { type Hash, createHash, timingSafeEqual } from "node:crypto"
import { CookieMap } from "./cookie-map.ts"
import { NodeFile } from "./file.ts"

/** Node has no xxHash3. Hyper only uses it for ETags, so any stable 64-bit digest works. */
export function hash64(input: string | ArrayBufferView | ArrayBufferLike): bigint {
  const data =
    typeof input === "string"
      ? input
      : ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : new Uint8Array(input)
  return createHash("sha256").update(data).digest().readBigUInt64BE(0)
}

class CryptoHasher {
  readonly #hash: Hash

  constructor(algorithm: string) {
    this.#hash = createHash(algorithm)
  }
  update(data: string | Uint8Array): this {
    this.#hash.update(data)
    return this
  }
  digest(encoding: "hex" | "base64" | "base64url"): string {
    return this.#hash.digest(encoding)
  }
}

/** Define `Bun` and `crypto.timingSafeEqual` where they're missing. Does nothing under Bun. */
export function installBunGlobals(): void {
  if (typeof Bun === "undefined") {
    Object.defineProperty(globalThis, "Bun", {
      configurable: true,
      value: {
        CookieMap,
        CryptoHasher,
        env: process.env,
        file: (path: string, opts?: { readonly type?: string }) => new NodeFile(path, opts?.type),
        hash: { xxHash3: hash64 },
        nanoseconds: () => Math.round(performance.now() * 1e6),
      },
    })
  }
  if (typeof crypto.timingSafeEqual !== "function") {
    Object.defineProperty(crypto, "timingSafeEqual", { configurable: true, value: timingSafeEqual })
  }
}

/**
 * `neon dev` replaces the global `Response` after the function has loaded. Native responses
 * (`clone()`, `fetch()`) then fail `instanceof Response` and would be sent as JSON `{}`.
 */
export function restoreNativeResponse(): void {
  const native: unknown = Object.getPrototypeOf(Response)
  if (typeof native === "function" && native !== Function.prototype) {
    globalThis.Response = native as typeof Response
  }
}
